import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CaptureService } from '../src/capture/capture.service';
import { DbService } from '../src/db/db.service';

describe('Global storage budget (end to end)', () => {
  let app: NestExpressApplication;
  let dbs: DbService;
  let capture: CaptureService;

  // A fresh in-memory database per test, so totals never leak between tests.
  beforeEach(async () => {
    process.env.HOOKPIT_DB = ':memory:';
    process.env.HOOKPIT_CAPTURE_RATE_LIMIT = '0';
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ bodyParser: false });
    configureApp(app);
    await app.init();
    dbs = app.get(DbService);
    capture = app.get(CaptureService);
  });
  afterEach(async () => {
    delete process.env.HOOKPIT_MAX_TOTAL_BYTES;
    delete process.env.HOOKPIT_MAX_REQUESTS_PER_ENDPOINT;
    await app.close();
  });

  const http = () => request(app.getHttpServer());
  const newSlug = async () => (await http().post('/api/endpoints').expect(201)).body.slug as string;
  const send = (slug: string, body: string) => http().post(`/h/${slug}`).set('content-type', 'text/plain').send(body);
  const bodies = (slug: string) => capture.list(slug, 100000).map((r) => r.body);
  const evicted = (slug: string) => capture.getEndpoint(slug)!.evicted;
  const total = () => (dbs.db.prepare('SELECT total_bytes AS t FROM storage WHERE id = 1').get() as { t: number }).t;
  const actualTotal = () =>
    (dbs.db.prepare('SELECT COALESCE(SUM(body_size + length(headers) + length(query)), 0) AS t FROM requests').get() as { t: number }).t;

  // Size of one capture in this test setup (all bodies have the same length).
  async function unitSize(): Promise<number> {
    const probe = await newSlug();
    await send(probe, 'p00').expect(200);
    return total();
  }

  it('deletes the oldest captures across endpoints, in arrival order', async () => {
    const unit = await unitSize(); // the probe endpoint holds one capture (its newest, never deleted)
    process.env.HOOKPIT_MAX_TOTAL_BYTES = String(12 * unit);
    const a = await newSlug();
    const b = await newSlug();
    const order: string[] = [];
    for (let i = 1; i <= 10; i++) {
      for (const [slug, tag] of [[a, 'a'], [b, 'b']] as const) {
        const body = `${tag}${String(i).padStart(2, '0')}`;
        order.push(body);
        await send(slug, body).expect(200);
      }
    }
    const survivors = new Set([...bodies(a), ...bodies(b)]);
    const kept = order.filter((x) => survivors.has(x));
    // what survives is exactly the newest stretch of what arrived: nothing newer was deleted before something older
    expect(kept).toEqual(order.slice(order.length - kept.length));
    expect(kept.length).toBeLessThan(order.length);
    expect(kept.length).toBeGreaterThan(0);
    // both endpoints lost some of their old captures, not just one of them
    expect(evicted(a)).toBeGreaterThan(0);
    expect(evicted(b)).toBeGreaterThan(0);
  });

  it('counts every global deletion on the endpoint it came from', async () => {
    const unit = await unitSize();
    process.env.HOOKPIT_MAX_TOTAL_BYTES = String(8 * unit);
    const a = await newSlug();
    const b = await newSlug();
    for (let i = 0; i < 15; i++) await send(i % 3 === 0 ? b : a, `x${String(i).padStart(2, '0')}`).expect(200);
    expect(evicted(a) + evicted(b)).toBe(15 - bodies(a).length - bodies(b).length);
    expect(evicted(a)).toBeGreaterThan(0);
  });

  it('never refuses a delivery, and keeps the newest capture of every endpoint', async () => {
    process.env.HOOKPIT_MAX_TOTAL_BYTES = '1'; // absurdly small
    const slugs = [await newSlug(), await newSlug(), await newSlug()];
    for (let round = 0; round < 3; round++) {
      for (const [i, slug] of slugs.entries()) await send(slug, `n${round}${i}`).expect(200);
    }
    for (const [i, slug] of slugs.entries()) expect(bodies(slug)).toEqual([`n2${i}`]);
  });

  it('deletes down to 95% of the budget, so it does not run on every request', async () => {
    const unit = await unitSize();
    const budget = 40 * unit;
    process.env.HOOKPIT_MAX_TOTAL_BYTES = String(budget);
    const a = await newSlug();
    const seenTotals: number[] = [];
    for (let i = 0; i < 60; i++) {
      await send(a, `y${String(i).padStart(2, '0')}`).expect(200);
      seenTotals.push(total());
    }
    expect(Math.max(...seenTotals)).toBeLessThanOrEqual(budget);
    // after a clean-up the total sits below the budget with some room, not right at it
    expect(Math.min(...seenTotals.slice(-15))).toBeLessThanOrEqual(Math.floor(budget * 0.95));
  });

  it('0 switches the global budget off', async () => {
    const unit = await unitSize();
    process.env.HOOKPIT_MAX_TOTAL_BYTES = '0';
    const a = await newSlug();
    for (let i = 0; i < 20; i++) await send(a, `z${String(i).padStart(2, '0')}`).expect(200);
    expect(bodies(a)).toHaveLength(20);
    expect(evicted(a)).toBe(0);
    expect(total()).toBeGreaterThan(unit * 20);
  });

  it('nothing is deleted while the total is within the budget', async () => {
    const unit = await unitSize();
    process.env.HOOKPIT_MAX_TOTAL_BYTES = String(100 * unit);
    const a = await newSlug();
    for (let i = 0; i < 20; i++) await send(a, `w${String(i).padStart(2, '0')}`).expect(200);
    expect(bodies(a)).toHaveLength(20);
    expect(evicted(a)).toBe(0);
  });

  it('keeps the running total equal to the real total through every kind of deletion', async () => {
    const unit = await unitSize();
    process.env.HOOKPIT_MAX_TOTAL_BYTES = String(14 * unit);
    process.env.HOOKPIT_MAX_REQUESTS_PER_ENDPOINT = '6'; // per-endpoint deletions as well as global ones
    const slugs = [await newSlug(), await newSlug(), await newSlug()];
    for (let i = 0; i < 60; i++) {
      // one busy endpoint (hits its own count limit) and two quiet ones (the global budget handles them)
      const slug = i % 5 !== 0 ? slugs[0] : slugs[1 + (Math.floor(i / 5) % 2)];
      await send(slug, `m${String(i % 100).padStart(2, '0')}`).expect(200);
      expect(total()).toBe(actualTotal());
    }
    expect(evicted(slugs[0])).toBeGreaterThan(0); // per-endpoint limit fired
    expect(evicted(slugs[1]) + evicted(slugs[2])).toBeGreaterThan(0); // global budget fired
  });

  it('uses a generous default (2 GiB) so normal use is never affected', async () => {
    const a = await newSlug();
    for (let i = 0; i < 30; i++) await send(a, `d${i}`).expect(200);
    expect(bodies(a)).toHaveLength(30);
    expect(evicted(a)).toBe(0);
  });
});
