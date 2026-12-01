import type { NextFunction, Request, Response } from 'express';

/**
 * Lower-cases a Host value and removes the port and any trailing dot:
 * "Hooks.Example.com:443" -> "hooks.example.com", "[::1]:4000" -> "::1".
 */
export function normalizeHost(value: string | undefined): string {
  let host = (value ?? '').trim().toLowerCase();
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    host = end > 0 ? host.slice(1, end) : host;
  } else if (host.split(':').length === 2) {
    host = host.split(':')[0]; // name:port (a bare IPv6 address has more colons)
  }
  return host.replace(/\.$/, '');
}

/**
 * Optional split of the capture URLs (/h/*) from everything else (the dashboard's /api/*).
 * With captureHost set, /h/* answers only for that host name and every other path only for
 * other host names; a mismatch is a plain 404. Mock responses are attacker-influenced content,
 * so serving them from their own host name keeps them out of the dashboard's origin.
 * With no captureHost the middleware does nothing.
 */
export function captureHostSplit(captureHost: string | undefined) {
  const wanted = normalizeHost(captureHost);
  return function split(req: Request, res: Response, next: NextFunction) {
    if (!wanted) return next();
    const isCapture = req.path === '/h' || req.path.startsWith('/h/');
    const onCaptureHost = normalizeHost(req.headers.host) === wanted;
    if (isCapture === onCaptureHost) return next();
    res.status(404).json({ ok: false, error: 'Not found' });
  };
}
