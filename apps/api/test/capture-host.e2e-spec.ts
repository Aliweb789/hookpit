import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { normalizeHost } from '../src/capture-host';

async function startApp(captureHost?: string) {
  process.env.HOOKPIT_DB = ':memory:';
  if (captureHost === undefined) delete process.env.HOOKPIT_CAPTURE_HOST;
  else process.env.HOOKPIT_CAPTURE_HOST = captureHost;
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ bodyParser: false });
  configureApp(app);
  await app.init();
  return app;
}

describe('normalizeHost', () => {
  it.each([
    ['Hooks.Example.com', 'hooks.example.com'],
    ['hooks.example.com:443', 'hooks.example.com'],
    ['hooks.example.com.', 'hooks.example.com'],
    ['HOOKS.example.com.:4000', 'hooks.example.com'],
    ['[::1]:4000', '::1'],
    ['  localhost ', 'localhost'],
    [undefined, ''],
  ])('%s -> %s', (input, expected) => expect(normalizeHost(input)).toBe(expected));
});

describe('Separate capture host (end to end)', () => {
  afterEach(() => delete process.env.HOOKPIT_CAPTURE_HOST);

  it('serves /h/* only on the capture host and /api/* only elsewhere', async () => {
    const app = await startApp('hooks.example.com');
    try {
      const http = () => request(app.getHttpServer());
      const slug = (await http().post('/api/endpoints').set('Host', 'app.example.com').expect(201)).body.slug;

      // capture host: captures work, the API does not
      await http().post(`/h/${slug}`).set('Host', 'hooks.example.com').send('x').expect(200);
      await http().post('/api/endpoints').set('Host', 'hooks.example.com').expect(404);
      await http().get(`/api/endpoints/${slug}/requests`).set('Host', 'hooks.example.com').expect(404);

      // any other host: the API works, captures do not (and nothing is stored)
      await http().post(`/h/${slug}`).set('Host', 'app.example.com').send('y').expect(404);
      const list = await http().get(`/api/endpoints/${slug}/requests`).set('Host', 'app.example.com').expect(200);
      expect(list.body).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('ignores port and letter case in the Host header, and a trailing dot', async () => {
    const app = await startApp('Hooks.Example.com');
    try {
      const http = () => request(app.getHttpServer());
      const slug = (await http().post('/api/endpoints').set('Host', 'app.example.com').expect(201)).body.slug;
      for (const host of ['hooks.example.com:8443', 'HOOKS.EXAMPLE.COM', 'hooks.example.com.']) {
        await http().post(`/h/${slug}`).set('Host', host).send('x').expect(200);
      }
      await http().post(`/h/${slug}`).set('Host', 'hooks.example.com.evil.test').send('x').expect(404);
    } finally {
      await app.close();
    }
  });

  it('answers 404 for the bare /h path on the wrong host too', async () => {
    const app = await startApp('hooks.example.com');
    try {
      await request(app.getHttpServer()).get('/h').set('Host', 'app.example.com').expect(404);
    } finally {
      await app.close();
    }
  });

  it.each([['unset', undefined], ['empty', '']])('changes nothing when %s', async (_l, value) => {
    const app = await startApp(value);
    try {
      const http = () => request(app.getHttpServer());
      const slug = (await http().post('/api/endpoints').set('Host', 'anything.test').expect(201)).body.slug;
      await http().post(`/h/${slug}`).set('Host', 'other.test').send('x').expect(200);
      await http().get(`/api/endpoints/${slug}/requests`).set('Host', 'hooks.example.com').expect(200);
    } finally {
      await app.close();
    }
  });
});
