import { Injectable, OnModuleDestroy } from '@nestjs/common';
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// Owns the one SQLite connection for the whole app.
// Bytes one stored capture takes: body, headers and query. Used by the storage limits.
export const REQUEST_SIZE_SQL = 'body_size + length(headers) + length(query)';

@Injectable()
export class DbService implements OnModuleDestroy {
  readonly db: Database.Database;

  constructor() {
    const file = process.env.HOOKPIT_DB ?? './data/hookpit.sqlite';
    mkdirSync(dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL'); // faster, safer concurrent writes
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS endpoints (
        slug       TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        evicted    INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS requests (
        id          TEXT PRIMARY KEY,
        slug        TEXT NOT NULL REFERENCES endpoints(slug),
        method      TEXT NOT NULL,
        path        TEXT NOT NULL,
        query       TEXT NOT NULL,   -- JSON string
        headers     TEXT NOT NULL,   -- JSON string
        body        TEXT NOT NULL,
        body_size   INTEGER NOT NULL,
        ip          TEXT NOT NULL,
        received_at TEXT NOT NULL
      );
      -- One row: how many bytes all stored captures take, kept up to date on every insert and
      -- delete so the global storage budget does not have to add up every row each time.
      CREATE TABLE IF NOT EXISTS storage (
        id          INTEGER PRIMARY KEY CHECK (id = 1),
        total_bytes INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_requests_slug_time
        ON requests (slug, received_at DESC);
      CREATE TABLE IF NOT EXISTS mock_rules (
        id         TEXT PRIMARY KEY,
        slug       TEXT NOT NULL REFERENCES endpoints(slug),
        position   INTEGER NOT NULL,          -- rules are tried in this order
        method     TEXT NOT NULL,             -- an HTTP method, or '*' for any
        path       TEXT NOT NULL,             -- pattern such as /users/:id
        status     INTEGER NOT NULL,
        headers    TEXT NOT NULL,             -- JSON object
        body       TEXT NOT NULL,             -- may contain {{placeholders}}, or base64
        body_encoding TEXT NOT NULL DEFAULT 'text', -- 'text' or 'base64'
        delay_ms   INTEGER NOT NULL,
        enabled    INTEGER NOT NULL,          -- 1 or 0
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS signing_configs (
        slug       TEXT PRIMARY KEY REFERENCES endpoints(slug),
        provider   TEXT NOT NULL,             -- github, stripe or slack
        secret     TEXT NOT NULL,             -- write-only: never sent back by the API
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mock_rules_slug
        ON mock_rules (slug, position);
    `);
    this.migrate();
  }

  // Columns added after a table was first released. CREATE TABLE IF NOT EXISTS
  // leaves existing databases untouched, so add any missing column here.
  private migrate() {
    const columns = this.db.prepare('PRAGMA table_info(mock_rules)').all() as { name: string }[];
    if (!columns.some((c) => c.name === 'body_encoding')) {
      this.db.exec("ALTER TABLE mock_rules ADD COLUMN body_encoding TEXT NOT NULL DEFAULT 'text'");
    }
    // How many captures were deleted from this endpoint to stay within the storage limits.
    const endpointColumns = this.db.prepare('PRAGMA table_info(endpoints)').all() as { name: string }[];
    if (!endpointColumns.some((c) => c.name === 'evicted')) {
      this.db.exec('ALTER TABLE endpoints ADD COLUMN evicted INTEGER NOT NULL DEFAULT 0');
    }
    // Start the running total from what is already stored (only when it does not exist yet).
    if (!this.db.prepare('SELECT 1 FROM storage WHERE id = 1').get()) {
      this.db
        .prepare(`INSERT INTO storage (id, total_bytes)
                  SELECT 1, COALESCE(SUM(${REQUEST_SIZE_SQL}), 0) FROM requests`)
        .run();
    }
  }

  onModuleDestroy() {
    this.db.close();
  }
}
