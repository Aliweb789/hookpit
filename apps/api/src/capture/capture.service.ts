import { Injectable } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import { Observable, Subject, filter } from 'rxjs';
import { DbService, REQUEST_SIZE_SQL } from '../db/db.service';
import { envInt } from '../rate-limit';

// Storage limits per endpoint. Old captures are deleted to make room, so new
// deliveries are never refused. Set a limit to 0 to switch it off.
export const DEFAULT_MAX_REQUESTS = 1000;
export const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
export const DEFAULT_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
// When the global budget is exceeded, delete down to this share of it, so the work is done
// once in a while instead of on every single request.
const GLOBAL_TARGET = 0.95;

export interface CapturedRequest {
  id: string;
  slug: string;
  method: string;
  path: string;
  query: Record<string, unknown>;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  bodySize: number;
  ip: string;
  receivedAt: string;
}

@Injectable()
export class CaptureService {
  // A Subject is a live "megaphone": we push new requests in,
  // and every open SSE connection listens on the other side.
  private readonly live = new Subject<CapturedRequest>();

  constructor(private readonly dbs: DbService) {}

  createEndpoint() {
    const slug = randomBytes(6).toString('hex'); // 12 hex chars, hard to guess
    const createdAt = new Date().toISOString();
    this.dbs.db
      .prepare('INSERT INTO endpoints (slug, created_at) VALUES (?, ?)')
      .run(slug, createdAt);
    return { slug, createdAt };
  }

  // Basic facts about an endpoint. `evicted` is how many captures were deleted to stay
  // within the storage limits, so a "missing" request has a visible explanation.
  getEndpoint(slug: string): { slug: string; createdAt: string; evicted: number } | undefined {
    const row = this.dbs.db
      .prepare('SELECT slug, created_at, evicted FROM endpoints WHERE slug = ?')
      .get(slug) as { slug: string; created_at: string; evicted: number } | undefined;
    return row && { slug: row.slug, createdAt: row.created_at, evicted: row.evicted };
  }

  endpointExists(slug: string): boolean {
    return !!this.dbs.db.prepare('SELECT 1 FROM endpoints WHERE slug = ?').get(slug);
  }

  record(input: Omit<CapturedRequest, 'id' | 'receivedAt'>): CapturedRequest {
    const captured: CapturedRequest = {
      ...input,
      id: randomUUID(),
      receivedAt: new Date().toISOString(),
    };
    // "?" placeholders keep user data out of the SQL text (prevents SQL injection).
    // Insert and prune together, so the endpoint never holds more than its limits.
    this.dbs.db.transaction(() => {
      this.dbs.db
        .prepare(
        `INSERT INTO requests
           (id, slug, method, path, query, headers, body, body_size, ip, received_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          captured.id,
          captured.slug,
          captured.method,
          captured.path,
          JSON.stringify(captured.query),
          JSON.stringify(captured.headers),
          captured.body,
          captured.bodySize,
          captured.ip,
          captured.receivedAt,
        );
      const size = (
        this.dbs.db.prepare(`SELECT ${REQUEST_SIZE_SQL} AS size FROM requests WHERE id = ?`).get(captured.id) as {
          size: number;
        }
      ).size;
      this.dbs.db.prepare('UPDATE storage SET total_bytes = total_bytes + ? WHERE id = 1').run(size);
      this.prune(captured.slug);
      this.pruneGlobal();
    })();
    this.live.next(captured); // wake up every listener
    return captured;
  }

  // Delete the oldest captures of one endpoint until it is within both limits.
  // The newest capture is always kept.
  private prune(slug: string) {
    const maxRequests = envInt('HOOKPIT_MAX_REQUESTS_PER_ENDPOINT', DEFAULT_MAX_REQUESTS);
    const maxBytes = envInt('HOOKPIT_MAX_BYTES_PER_ENDPOINT', DEFAULT_MAX_BYTES);
    if (maxRequests === 0 && maxBytes === 0) return;

    const rows = this.dbs.db
      .prepare(
        `SELECT id, ${REQUEST_SIZE_SQL} AS size
         FROM requests WHERE slug = ? ORDER BY received_at DESC, rowid DESC`,
      )
      .all(slug) as { id: string; size: number }[];

    let keep = 0;
    let bytes = 0;
    for (const row of rows) {
      bytes += row.size;
      if (keep > 0 && ((maxRequests > 0 && keep >= maxRequests) || (maxBytes > 0 && bytes > maxBytes))) break;
      keep++;
    }
    if (keep === rows.length) return;
    const del = this.dbs.db.prepare('DELETE FROM requests WHERE id = ?');
    const doomed = rows.slice(keep);
    for (const row of doomed) del.run(row.id);
    this.dbs.db.prepare('UPDATE endpoints SET evicted = evicted + ? WHERE slug = ?').run(doomed.length, slug);
    this.dbs.db
      .prepare('UPDATE storage SET total_bytes = total_bytes - ? WHERE id = 1')
      .run(doomed.reduce((sum, row) => sum + row.size, 0));
  }

  // The per-endpoint limits do not bound the whole server: endpoints are unlimited, so
  // 20,000 endpoints at 50 MB is still a terabyte. This is a budget for everything together.
  // When it is exceeded, delete the oldest captures anywhere (in the order they arrived),
  // except the newest capture of every endpoint, and count each deletion on its endpoint.
  private pruneGlobal() {
    const budget = envInt('HOOKPIT_MAX_TOTAL_BYTES', DEFAULT_MAX_TOTAL_BYTES);
    if (budget === 0) return;
    const db = this.dbs.db;
    let total = (db.prepare('SELECT total_bytes FROM storage WHERE id = 1').get() as { total_bytes: number }).total_bytes;
    if (total <= budget) return;

    const target = Math.floor(budget * GLOBAL_TARGET);
    const candidates = db
      .prepare(
        `SELECT id, slug, ${REQUEST_SIZE_SQL} AS size FROM requests
         WHERE rowid NOT IN (SELECT MAX(rowid) FROM requests GROUP BY slug)
         ORDER BY rowid ASC`,
      )
      .iterate() as Iterable<{ id: string; slug: string; size: number }>;

    const del = db.prepare('DELETE FROM requests WHERE id = ?');
    const perSlug = new Map<string, number>();
    const doomed: string[] = [];
    for (const row of candidates) {
      if (total <= target) break;
      doomed.push(row.id); // delete after the scan: SQLite is still reading these rows
      perSlug.set(row.slug, (perSlug.get(row.slug) ?? 0) + 1);
      total -= row.size;
    }
    for (const id of doomed) del.run(id);
    const bump = db.prepare('UPDATE endpoints SET evicted = evicted + ? WHERE slug = ?');
    for (const [slug, n] of perSlug) bump.run(n, slug);
    db.prepare('UPDATE storage SET total_bytes = ? WHERE id = 1').run(total);
  }

  list(slug: string, limit = 100): CapturedRequest[] {
    const rows = this.dbs.db
      .prepare(
        // rowid breaks ties between requests received in the same millisecond, so the order is stable
        'SELECT * FROM requests WHERE slug = ? ORDER BY received_at DESC, rowid DESC LIMIT ?',
      )
      .all(slug, limit) as any[];
    return rows.map((r) => this.toCaptured(r));
  }

  // One captured request by id, but only if it belongs to this slug.
  getById(slug: string, id: string): CapturedRequest | undefined {
    const row = this.dbs.db
      .prepare('SELECT * FROM requests WHERE slug = ? AND id = ?')
      .get(slug, id);
    return row ? this.toCaptured(row as any) : undefined;
  }

  private toCaptured(r: any): CapturedRequest {
    return {
      id: r.id,
      slug: r.slug,
      method: r.method,
      path: r.path,
      query: JSON.parse(r.query),
      headers: JSON.parse(r.headers),
      body: r.body,
      bodySize: r.body_size,
      ip: r.ip,
      receivedAt: r.received_at,
    };
  }

  // Stream of new requests for one slug.
  stream(slug: string): Observable<CapturedRequest> {
    return this.live.pipe(filter((r) => r.slug === slug));
  }
}
