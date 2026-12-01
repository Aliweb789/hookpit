import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { DbService } from '../src/db/db.service';
import { rateLimit } from '../src/rate-limit';

async function startApp(env: Record<string, string>) {
  process.env.HOOKPIT_DB = ':memory:';
  Object.assign(process.env, env);
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ bodyParser: false });
  configureApp(app);
  await app.init();
  return app;
}

describe('Rate limiting (end to end)', () => {
  const keys = ['HOOKPIT_REPLAY_RATE_LIMIT', 'HOOKPIT_CAPTURE_RATE_LIMIT', 'HOOKPIT_CREATE_RATE_LIMIT', 'HOOKPIT_RATE_WINDOW_MS', 'HOOKPIT_TRUST_PROXY'];
  afterEach(() => keys.forEach((k) => delete process.env[k]));

  it('answers 429 with Retry-After once capture goes over the limit, per slug', async () => {
    const app = await startApp({ HOOKPIT_CAPTURE_RATE_LIMIT: '3', HOOKPIT_RATE_WINDOW_MS: '60000' });
    try {
      const a = (await request(app.getHttpServer()).post('/api/endpoints')).body.slug;
      const b = (await request(app.getHttpServer()).post('/api/endpoints')).body.slug;
      for (let i = 0; i < 3; i++) await request(app.getHttpServer()).post(`/h/${a}`).send('x').expect(200);

      const limited = await request(app.getHttpServer()).post(`/h/${a}`).send('x').expect(429);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(limited.body.ok).toBe(false);

      // Another endpoint is not affected.
      await request(app.getHttpServer()).post(`/h/${b}`).send('x').expect(200);
      // Nothing over the limit was stored.
      const stored = await request(app.getHttpServer()).get(`/api/endpoints/${a}/requests`);
      expect(stored.body).toHaveLength(3);
    } finally {
      await app.close();
    }
  });

  it('limits replay per client and leaves reading requests alone', async () => {
    const app = await startApp({ HOOKPIT_REPLAY_RATE_LIMIT: '2' });
    try {
      const slug = (await request(app.getHttpServer()).post('/api/endpoints')).body.slug;
      await request(app.getHttpServer()).post(`/h/${slug}`).send('{}').expect(200);
      const id = (await request(app.getHttpServer()).get(`/api/endpoints/${slug}/requests`)).body[0].id;
      const replay = () =>
        request(app.getHttpServer()).post(`/api/endpoints/${slug}/requests/${id}/replay`).send({ url: 'http://127.0.0.1:1/' });

      // Blocked by the SSRF guard (403), but each attempt still counts against the limit.
      await replay().expect(403);
      await replay().expect(403);
      const limited = await replay().expect(429);
      expect(limited.headers['retry-after']).toBeDefined();

      await request(app.getHttpServer()).get(`/api/endpoints/${slug}/requests`).expect(200);
    } finally {
      await app.close();
    }
  });

  it('can be switched off with a limit of 0', async () => {
    const app = await startApp({ HOOKPIT_CAPTURE_RATE_LIMIT: '0' });
    try {
      const slug = (await request(app.getHttpServer()).post('/api/endpoints')).body.slug;
      for (let i = 0; i < 10; i++) await request(app.getHttpServer()).post(`/h/${slug}`).send('x').expect(200);
    } finally {
      await app.close();
    }
  });
});

describe('Rate limiting endpoint creation (end to end)', () => {
  const keys = ['HOOKPIT_CREATE_RATE_LIMIT', 'HOOKPIT_RATE_WINDOW_MS', 'HOOKPIT_TRUST_PROXY'];
  afterEach(() => keys.forEach((k) => delete process.env[k]));
  const create = (app: NestExpressApplication, ip?: string) => {
    const r = request(app.getHttpServer()).post('/api/endpoints');
    return ip ? r.set('X-Forwarded-For', ip) : r;
  };
  const countEndpoints = (app: NestExpressApplication) =>
    (app.get(DbService).db.prepare('SELECT COUNT(*) AS n FROM endpoints').get() as { n: number }).n;

  it('answers 429 with Retry-After once one client creates too many, and creates nothing more', async () => {
    const app = await startApp({ HOOKPIT_CREATE_RATE_LIMIT: '3' });
    try {
      for (let i = 0; i < 3; i++) await create(app).expect(201);
      const limited = await create(app).expect(429);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(limited.body.ok).toBe(false);
      expect(countEndpoints(app)).toBe(3);
    } finally {
      await app.close();
    }
  });

  it('does not limit reading or configuring existing endpoints, or capturing', async () => {
    const app = await startApp({ HOOKPIT_CREATE_RATE_LIMIT: '1' });
    try {
      const slug = (await create(app).expect(201)).body.slug;
      await create(app).expect(429);
      const http = () => request(app.getHttpServer());
      await http().get(`/api/endpoints/${slug}`).expect(200);
      await http().get(`/api/endpoints/${slug}/requests`).expect(200);
      await http().post(`/api/endpoints/${slug}/mocks`)
        .send({ method: '*', path: '/', status: 200, headers: {}, body: 'ok' }).expect(201);
      await http().put(`/api/endpoints/${slug}/signing`).send({ provider: 'github', secret: 's' }).expect(200);
      await http().post(`/h/${slug}`).send('x').expect(200);
    } finally {
      await app.close();
    }
  });

  it('counts each client separately (behind a proxy, by the forwarded address)', async () => {
    const app = await startApp({ HOOKPIT_CREATE_RATE_LIMIT: '2', HOOKPIT_TRUST_PROXY: '1' });
    try {
      await create(app, '203.0.113.1').expect(201);
      await create(app, '203.0.113.1').expect(201);
      await create(app, '203.0.113.1').expect(429);
      await create(app, '203.0.113.2').expect(201); // a different client is not affected
    } finally {
      await app.close();
    }
  });

  it('lets a client create again once the window has passed', async () => {
    const app = await startApp({ HOOKPIT_CREATE_RATE_LIMIT: '1', HOOKPIT_RATE_WINDOW_MS: '300' });
    try {
      await create(app).expect(201);
      await create(app).expect(429);
      await new Promise((resolve) => setTimeout(resolve, 400));
      await create(app).expect(201);
    } finally {
      await app.close();
    }
  });

  it('can be switched off with a limit of 0', async () => {
    const app = await startApp({ HOOKPIT_CREATE_RATE_LIMIT: '0' });
    try {
      for (let i = 0; i < 100; i++) await create(app).expect(201);
    } finally {
      await app.close();
    }
  });

  it('defaults to 60 per window, which normal use does not reach', async () => {
    const app = await startApp({});
    try {
      for (let i = 0; i < 60; i++) await create(app).expect(201);
      await create(app).expect(429);
    } finally {
      await app.close();
    }
  });
});

describe('Rate limit answers are readable by the dashboard (CORS)', () => {
  const keys = ['HOOKPIT_CREATE_RATE_LIMIT', 'HOOKPIT_REPLAY_RATE_LIMIT', 'HOOKPIT_CAPTURE_RATE_LIMIT'];
  afterEach(() => keys.forEach((k) => delete process.env[k]));
  const ORIGIN = 'http://localhost:3000';

  it('a 429 carries Access-Control-Allow-Origin for create, capture and replay', async () => {
    const app = await startApp({
      HOOKPIT_CREATE_RATE_LIMIT: '1', HOOKPIT_CAPTURE_RATE_LIMIT: '1', HOOKPIT_REPLAY_RATE_LIMIT: '1',
    });
    try {
      const http = () => request(app.getHttpServer());
      const slug = (await http().post('/api/endpoints').set('Origin', ORIGIN).expect(201)).body.slug;
      await http().post(`/h/${slug}`).send('x').expect(200);
      const id = (await http().get(`/api/endpoints/${slug}/requests`)).body[0].id;
      const replay = () =>
        http().post(`/api/endpoints/${slug}/requests/${id}/replay`).set('Origin', ORIGIN).send({ url: 'http://127.0.0.1:1/' });
      await replay().expect(403); // uses up the single replay allowed

      const responses = [
        await http().post('/api/endpoints').set('Origin', ORIGIN).expect(429),
        await http().post(`/h/${slug}`).set('Origin', ORIGIN).send('x').expect(429),
        await replay().expect(429),
      ];
      for (const res of responses) expect(res.headers['access-control-allow-origin']).toBeDefined();
    } finally {
      await app.close();
    }
  });
});

describe('rateLimit window', () => {
  it('lets requests through again once the window has passed', () => {
    jest.useFakeTimers();
    try {
      const limiter = rateLimit({ windowMs: 1000, max: 1, key: () => 'k' });
      const res = () => {
        const r: { status: jest.Mock; json: jest.Mock; setHeader: jest.Mock } = {
          status: jest.fn(), json: jest.fn(), setHeader: jest.fn(),
        };
        r.status.mockReturnValue(r);
        return r;
      };
      const next = jest.fn();

      limiter({} as never, res() as never, next);
      expect(next).toHaveBeenCalledTimes(1);

      const blocked = res();
      limiter({} as never, blocked as never, next);
      expect(blocked.status).toHaveBeenCalledWith(429);
      expect(next).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(1001);
      limiter({} as never, res() as never, next);
      expect(next).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('Rate limiting: unknown capture slugs', () => {
  afterEach(() => ['HOOKPIT_CAPTURE_RATE_LIMIT', 'HOOKPIT_RATE_WINDOW_MS'].forEach((k) => delete process.env[k]));

  it('answers 404 for unknown slugs, however many are tried, and never counts them', async () => {
    const app = await startApp({ HOOKPIT_CAPTURE_RATE_LIMIT: '2', HOOKPIT_RATE_WINDOW_MS: '60000' });
    try {
      for (let i = 0; i < 6; i++) await request(app.getHttpServer()).post('/h/nope').send('x').expect(404);
      const real = (await request(app.getHttpServer()).post('/api/endpoints')).body.slug;
      await request(app.getHttpServer()).post(`/h/${real}`).send('x').expect(200);
      await request(app.getHttpServer()).post(`/h/${real}`).send('x').expect(200);
      await request(app.getHttpServer()).post(`/h/${real}`).send('x').expect(429); // real endpoints still limited
    } finally {
      await app.close();
    }
  });
});

describe('rateLimit skip option', () => {
  it('lets skipped requests through uncounted and counts the rest', () => {
    const limiter = rateLimit({ windowMs: 60_000, max: 1, key: () => 'k', skip: (req: any) => req.skip });
    const run = (skip: boolean) => {
      const res: any = { setHeader: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };
      const next = jest.fn();
      limiter({ skip } as any, res, next);
      return { limited: res.status.mock.calls.length > 0, passed: next.mock.calls.length > 0 };
    };
    for (let i = 0; i < 5; i++) expect(run(true)).toEqual({ limited: false, passed: true });
    expect(run(false).passed).toBe(true);
    expect(run(false).limited).toBe(true);
  });
});
