import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DbService } from './db.service';

describe('DbService', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hookpit-db-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('adds body_encoding to a mock_rules table created before it existed, keeping the rows', () => {
    const file = join(dir, 'old.sqlite');
    const old = new Database(file);
    old.exec(`
      CREATE TABLE endpoints (slug TEXT PRIMARY KEY, created_at TEXT NOT NULL);
      CREATE TABLE mock_rules (
        id TEXT PRIMARY KEY, slug TEXT NOT NULL REFERENCES endpoints(slug), position INTEGER NOT NULL,
        method TEXT NOT NULL, path TEXT NOT NULL, status INTEGER NOT NULL, headers TEXT NOT NULL,
        body TEXT NOT NULL, delay_ms INTEGER NOT NULL, enabled INTEGER NOT NULL, created_at TEXT NOT NULL
      );
      INSERT INTO endpoints VALUES ('s1', '2026-01-01T00:00:00.000Z');
      INSERT INTO mock_rules VALUES ('r1', 's1', 1, '*', '/a', 200, '{}', 'hi', 0, 1, '2026-01-01T00:00:00.000Z');
    `);
    old.close();

    const previous = process.env.HOOKPIT_DB;
    process.env.HOOKPIT_DB = file;
    try {
      for (let i = 0; i < 2; i++) { // opening it again must not try to add the column twice
        const dbs = new DbService();
        expect(dbs.db.prepare('SELECT body, body_encoding FROM mock_rules WHERE id = ?').get('r1'))
          .toEqual({ body: 'hi', body_encoding: 'text' });
        dbs.onModuleDestroy();
      }
    } finally {
      // Assigning undefined would store the string "undefined" in process.env.
      if (previous === undefined) delete process.env.HOOKPIT_DB;
      else process.env.HOOKPIT_DB = previous;
    }
  });

  it('adds the evicted counter to an endpoints table created before it existed, starting at 0', () => {
    const file = join(dir, 'old2.sqlite');
    const old = new Database(file);
    old.exec(`
      CREATE TABLE endpoints (slug TEXT PRIMARY KEY, created_at TEXT NOT NULL);
      INSERT INTO endpoints VALUES ('s1', '2026-01-01T00:00:00.000Z');
    `);
    old.close();

    const previous = process.env.HOOKPIT_DB;
    process.env.HOOKPIT_DB = file;
    try {
      for (let i = 0; i < 2; i++) {
        const dbs = new DbService();
        expect(dbs.db.prepare('SELECT slug, evicted FROM endpoints').get()).toEqual({ slug: 's1', evicted: 0 });
        dbs.onModuleDestroy();
      }
    } finally {
      if (previous === undefined) delete process.env.HOOKPIT_DB;
      else process.env.HOOKPIT_DB = previous;
    }
  });

  it('starts the storage total from the captures an older database already holds, once', () => {
    const file = join(dir, 'old3.sqlite');
    const old = new Database(file);
    old.exec(`
      CREATE TABLE endpoints (slug TEXT PRIMARY KEY, created_at TEXT NOT NULL);
      CREATE TABLE requests (
        id TEXT PRIMARY KEY, slug TEXT NOT NULL REFERENCES endpoints(slug), method TEXT NOT NULL, path TEXT NOT NULL,
        query TEXT NOT NULL, headers TEXT NOT NULL, body TEXT NOT NULL, body_size INTEGER NOT NULL,
        ip TEXT NOT NULL, received_at TEXT NOT NULL
      );
      INSERT INTO endpoints VALUES ('s1', '2026-01-01T00:00:00.000Z');
      INSERT INTO requests VALUES ('a', 's1', 'POST', '/', '{}', '{"k":"v"}', 'hello', 5, '::1', '2026-01-01T00:00:00.000Z');
      INSERT INTO requests VALUES ('b', 's1', 'POST', '/', '{}', '{}', 'world!!', 7, '::1', '2026-01-01T00:00:01.000Z');
    `);
    old.close();
    const expected = 5 + 9 + 2 + (7 + 2 + 2); // body_size + headers + query, for both rows

    const previous = process.env.HOOKPIT_DB;
    process.env.HOOKPIT_DB = file;
    try {
      const first = new DbService();
      expect(first.db.prepare('SELECT total_bytes AS t FROM storage WHERE id = 1').get()).toEqual({ t: expected });
      first.db.prepare('UPDATE storage SET total_bytes = 999 WHERE id = 1').run();
      first.onModuleDestroy();
      const second = new DbService(); // opening again must keep the tracked value, not recount
      expect(second.db.prepare('SELECT total_bytes AS t FROM storage WHERE id = 1').get()).toEqual({ t: 999 });
      second.onModuleDestroy();
    } finally {
      if (previous === undefined) delete process.env.HOOKPIT_DB;
      else process.env.HOOKPIT_DB = previous;
    }
  });
});
