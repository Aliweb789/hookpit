import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CaptureService } from '../src/capture/capture.service';

describe('Storage limits per endpoint (end to end)', () => {
  let app: NestExpressApplication;
  let slug: string;

  beforeAll(async () => {
    process.env.HOOKPIT_DB = ':memory:';
    process.env.HOOKPIT_CAPTURE_RATE_LIMIT = '0'; // these tests send many requests quickly
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ bodyParser: false });
    configureApp(app);
    await app.init();
  });
  afterAll(() => app.close());
  afterEach(() => {
    delete process.env.HOOKPIT_MAX_REQUESTS_PER_ENDPOINT;
    delete process.env.HOOKPIT_MAX_BYTES_PER_ENDPOINT;
  });

  const http = () => request(app.getHttpServer());
  beforeEach(async () => {
    slug = (await http().post('/api/endpoints').expect(201)).body.slug;
  });

  const send = (body: string, s = slug) =>
    http().post(`/h/${s}`).set('content-type', 'text/plain').send(body);
  const bodies = async (s = slug) =>
    app.get(CaptureService).list(s, 100000).map((r) => r.body); // the HTTP list is capped at 100, so read the service

  it('keeps only the newest N requests, and still accepts new ones', async () => {
    process.env.HOOKPIT_MAX_REQUESTS_PER_ENDPOINT = '3';
    for (let i = 1; i <= 5; i++) await send(`r${i}`).expect(200);
    expect(await bodies()).toEqual(['r5', 'r4', 'r3']);
  });

  it('keeps total stored bytes under the cap by deleting the oldest', async () => {
    process.env.HOOKPIT_MAX_BYTES_PER_ENDPOINT = '4000';
    const big = 'x'.repeat(1000);
    for (let i = 0; i < 10; i++) await send(big + i).expect(200);
    const kept = await bodies();
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(10);
    expect(kept[0]).toBe(big + '9'); // newest survives
    expect(kept.length * 1000).toBeLessThanOrEqual(4000);
  });

  it('always keeps the newest request, even if it alone exceeds the byte cap', async () => {
    process.env.HOOKPIT_MAX_BYTES_PER_ENDPOINT = '100';
    await send('a'.repeat(5000)).expect(200);
    expect(await bodies()).toHaveLength(1);
  });

  it('0 switches a limit off', async () => {
    process.env.HOOKPIT_MAX_REQUESTS_PER_ENDPOINT = '0';
    process.env.HOOKPIT_MAX_BYTES_PER_ENDPOINT = '0';
    for (let i = 0; i < 1100; i++) await send('x');
    expect(await bodies()).toHaveLength(1100);
  }, 60000);

  it('applies the default count limit of 1000 when nothing is set', async () => {
    for (let i = 0; i < 1005; i++) await send('x');
    expect(await bodies()).toHaveLength(1000);
  }, 60000);

  it('does not touch other endpoints', async () => {
    process.env.HOOKPIT_MAX_REQUESTS_PER_ENDPOINT = '2';
    const other = (await http().post('/api/endpoints')).body.slug;
    await send('o1', other);
    for (let i = 1; i <= 4; i++) await send(`r${i}`);
    expect(await bodies(other)).toEqual(['o1']);
    expect(await bodies()).toEqual(['r4', 'r3']);
  });

  it('a gzip bomb is rejected and nothing is stored', async () => {
    const { gzipSync } = await import('node:zlib');
    await http().post(`/h/${slug}`).set('content-encoding', 'gzip').set('content-type', 'application/octet-stream')
      .send(gzipSync(Buffer.alloc(20 * 1024 * 1024))).expect(413);
    expect(await bodies()).toEqual([]);
  });

  describe('eviction counter', () => {
    const info = async (s = slug) => (await http().get(`/api/endpoints/${s}`).expect(200)).body;

    it('starts at 0 and returns the endpoint facts', async () => {
      expect(await info()).toEqual({ slug, createdAt: expect.any(String), evicted: 0 });
    });

    it('counts requests deleted by the request-count limit', async () => {
      process.env.HOOKPIT_MAX_REQUESTS_PER_ENDPOINT = '3';
      for (let i = 1; i <= 7; i++) await send(`r${i}`).expect(200);
      expect((await info()).evicted).toBe(4); // 7 sent, 3 kept
    });

    it('counts requests deleted by the byte limit', async () => {
      process.env.HOOKPIT_MAX_BYTES_PER_ENDPOINT = '4000';
      for (let i = 0; i < 10; i++) await send('x'.repeat(1000) + i).expect(200);
      const kept = (await bodies()).length;
      expect((await info()).evicted).toBe(10 - kept);
      expect(kept).toBeLessThan(10);
    });

    it('counts every request a single capture pushes out (for example after lowering a limit)', async () => {
      for (let i = 1; i <= 6; i++) await send(`r${i}`).expect(200);
      process.env.HOOKPIT_MAX_REQUESTS_PER_ENDPOINT = '2';
      await send('r7').expect(200); // one new request, five deletions
      expect((await info()).evicted).toBe(5);
      expect(await bodies()).toEqual(['r7', 'r6']);
    });

    it('does not count anything when nothing is deleted, or when limits are off', async () => {
      await send('a').expect(200);
      process.env.HOOKPIT_MAX_REQUESTS_PER_ENDPOINT = '0';
      process.env.HOOKPIT_MAX_BYTES_PER_ENDPOINT = '0';
      for (let i = 0; i < 5; i++) await send('b');
      expect((await info()).evicted).toBe(0);
    });

    it('counts per endpoint, not across endpoints', async () => {
      process.env.HOOKPIT_MAX_REQUESTS_PER_ENDPOINT = '2';
      const other = (await http().post('/api/endpoints')).body.slug;
      for (let i = 1; i <= 5; i++) await send(`r${i}`);
      await send('o1', other);
      expect((await info()).evicted).toBe(3);
      expect((await info(other)).evicted).toBe(0);
    });

    it('answers 404 for an unknown endpoint', async () => {
      await http().get('/api/endpoints/nope').expect(404);
    });
  });
});
