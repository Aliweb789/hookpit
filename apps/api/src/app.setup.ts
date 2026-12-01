import type { NestExpressApplication } from '@nestjs/platform-express';
import * as express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { captureHostSplit } from './capture-host';
import { CaptureService } from './capture/capture.service';
import { envInt, rateLimit } from './rate-limit';

// Shared by main.ts (production) and the e2e tests, so tests exercise the
// exact same raw-body behaviour that real users get.
export function configureApp(app: NestExpressApplication) {
  // The dashboard (a different origin in dev) needs permission to call us. This must come first:
  // otherwise an early answer such as 429 has no CORS headers and the browser reports it as
  // "could not reach the API" instead of letting the dashboard read it.
  app.enableCors();

  // Behind a reverse proxy the client IP is in X-Forwarded-For. Opt in with
  // HOOKPIT_TRUST_PROXY (a hop count such as 1, or true) so req.ip is the real client.
  const trustProxy = process.env.HOOKPIT_TRUST_PROXY;
  if (trustProxy) app.set('trust proxy', /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy === 'true');

  // Optional: serve /h/* only on HOOKPIT_CAPTURE_HOST and everything else only on other hosts.
  app.use(captureHostSplit(process.env.HOOKPIT_CAPTURE_HOST));

  // Rate limits. Set a limit to 0 to switch it off. The defaults leave normal local use alone.
  const windowMs = envInt('HOOKPIT_RATE_WINDOW_MS', 60_000);
  const replayMax = envInt('HOOKPIT_REPLAY_RATE_LIMIT', 30);
  const captureMax = envInt('HOOKPIT_CAPTURE_RATE_LIMIT', 600);
  const createMax = envInt('HOOKPIT_CREATE_RATE_LIMIT', 60);
  const capture = app.get(CaptureService);
  const createLimiter = rateLimit({ windowMs, max: createMax, key: (req) => `create:${req.ip ?? ''}` });
  const replayLimiter = rateLimit({ windowMs, max: replayMax, key: (req) => `replay:${req.ip ?? ''}` });
  const captureLimiter = rateLimit({
    windowMs,
    max: captureMax,
    key: (req) => `capture:${req.params.slug ?? ''}:${req.ip ?? ''}`,
    // An unknown slug is answered 404 anyway. Not counting it keeps random slugs out of the limiter's memory.
    skip: (req) => !capture.endpointExists(String(req.params.slug ?? '')),
  });
  // Only creating an endpoint (POST /api/endpoints exactly). Reading and configuring one are not limited.
  app.use('/api/endpoints', (req: Request, res: Response, next: NextFunction) =>
    req.method === 'POST' && (req.path === '/' || req.path === '') ? createLimiter(req, res, next) : next(),
  );
  app.use('/api/endpoints/:slug/requests/:id/replay', (req: Request, res: Response, next: NextFunction) =>
    req.method === 'POST' ? replayLimiter(req, res, next) : next(),
  );
  app.use('/h/:slug', captureLimiter);

  // Keep every body under /h/* as a raw Buffer, whatever its content type.
  app.use('/h', express.raw({ type: () => true, limit: '1mb' }));

  // The management API (/api/*) speaks normal JSON.
  app.use('/api', express.json({ limit: '1mb' }));

}
