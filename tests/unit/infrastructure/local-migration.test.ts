import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateLocalSchema, applyConcurrencyPragmas } from '../../../src/infrastructure/db/database.js';
import { SCHEMA_TABLES_SQL, SCHEMA_INDEXES_SQL } from '../../../src/infrastructure/db/schema.js';

/**
 * Local schema migration.
 *
 * Regression tests for a break I caused: adding `memories.scope` to the schema file made the server
 * fail to start on every database that already existed, with `no such column: scope`.
 * `CREATE TABLE IF NOT EXISTS` does nothing to a table that is already there, so the new column was
 * never added — and the new index on it was created anyway, which is what threw.
 *
 * A schema file describes a *fresh* database. An existing one needs a migration, and the order has to
 * be tables → migrations → indexes. These tests build a deliberately-old database to prove it,
 * because the only databases that can expose this class of bug are the ones that predate the change.
 */
describe('migrateLocalSchema', () => {
  let dir: string;
  const open: Database.Database[] = [];

  /** A `memories` table as it existed before ADR-018 — no `scope` column. */
  const OLD_MEMORIES = `
    CREATE TABLE memories (
      id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      memory_type TEXT NOT NULL,
      tier TEXT NOT NULL DEFAULT 'buffer',
      weight REAL NOT NULL DEFAULT 0.5,
      decay_rate REAL NOT NULL DEFAULT 0.1,
      access_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      last_accessed_at TEXT NOT NULL,
      project TEXT,
      category TEXT,
      tags TEXT NOT NULL DEFAULT '[]',
      source TEXT,
      embedding BLOB,
      confirmed INTEGER NOT NULL DEFAULT 0
    );`;

  const openDb = (file = 'chronicle.db') => {
    const db = new Database(join(dir, file));
    applyConcurrencyPragmas(db);
    open.push(db);
    return db;
  };

  const columns = (db: Database.Database, table: string) =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'chronicle-migrate-')); });
  afterEach(() => {
    while (open.length) open.pop()?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('adds a missing column to a table that already exists', () => {
    const db = openDb();
    db.exec(OLD_MEMORIES);
    expect(columns(db, 'memories')).not.toContain('scope');

    const added = migrateLocalSchema(db);

    expect(added).toContain('memories.scope');
    expect(columns(db, 'memories')).toContain('scope');
  });

  it('defaults existing rows rather than leaving them invalid', () => {
    // There is no chance to backfill before the column exists, so the DEFAULT is the contract.
    const db = openDb();
    db.exec(OLD_MEMORIES);
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO memories (id, content, memory_type, created_at, last_accessed_at)
       VALUES ('m-old', 'written before ADR-018', 'semantic', ?, ?)`,
    ).run(now, now);

    migrateLocalSchema(db);

    const row = db.prepare('SELECT scope FROM memories WHERE id = ?').get('m-old') as { scope: string };
    expect(row.scope).toBe('project');
  });

  it('gives an existing vector somewhere to record its space', () => {
    // The hazard is specific to this column: a database that already holds vectors comes out
    // of the migration with the vector set and the space NULL, which is the one row shape
    // findNeedingEmbedding has to recognise in order to repair it. The old table below has
    // an `embedding` column and no `embedding_model`, which is exactly that database.
    const db = openDb();
    db.exec(OLD_MEMORIES);
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO memories (id, content, memory_type, created_at, last_accessed_at, embedding)
       VALUES ('m-vec', 'embedded before the column existed', 'semantic', ?, ?, ?)`,
    ).run(now, now, Buffer.from(new Float32Array([1, 0]).buffer));

    const added = migrateLocalSchema(db);

    expect(added).toContain('memories.embedding_model');
    const row = db.prepare('SELECT embedding, embedding_model FROM memories WHERE id = ?')
      .get('m-vec') as { embedding: Buffer; embedding_model: string | null };
    // The vector survives, and its space is honestly unknown rather than wrongly assumed.
    expect(row.embedding).toBeInstanceOf(Buffer);
    expect(row.embedding_model).toBeNull();
  });

  it('is idempotent — a second run adds nothing and does not throw', () => {
    const db = openDb();
    db.exec(OLD_MEMORIES);
    migrateLocalSchema(db);

    expect(migrateLocalSchema(db)).toEqual([]);
    expect(() => migrateLocalSchema(db)).not.toThrow();
  });

  it('adds nothing to a database already created from the current schema', () => {
    const db = openDb();
    db.exec(SCHEMA_TABLES_SQL);

    expect(migrateLocalSchema(db)).toEqual([]);
  });

  it('does not fail on an empty database with no tables at all', () => {
    const db = openDb();

    expect(() => migrateLocalSchema(db)).not.toThrow();
    expect(migrateLocalSchema(db)).toEqual([]);
  });

  it('leaves the data in the migrated table intact', () => {
    const db = openDb();
    db.exec(OLD_MEMORIES);
    const now = new Date().toISOString();
    for (const id of ['a', 'b', 'c']) {
      db.prepare(
        `INSERT INTO memories (id, content, memory_type, created_at, last_accessed_at)
         VALUES (?, ?, 'semantic', ?, ?)`,
      ).run(id, `content ${id}`, now, now);
    }

    migrateLocalSchema(db);

    const rows = db.prepare('SELECT id, content FROM memories ORDER BY id').all() as
      Array<{ id: string; content: string }>;
    expect(rows.map((r) => r.id)).toEqual(['a', 'b', 'c']);
    expect(rows[0]?.content).toBe('content a');
  });

  describe('startup order: tables, then migrations, then indexes', () => {
    it('creating the indexes BEFORE the migration is what broke the server', () => {
      // The actual failure, reproduced: the index references a column the migration had not added.
      const db = openDb('wrong-order.db');
      db.exec(OLD_MEMORIES);

      expect(() => db.exec(SCHEMA_INDEXES_SQL)).toThrow(/no such column: scope/);
    });

    it('the correct order opens an old database cleanly', () => {
      const db = openDb('right-order.db');
      db.exec(OLD_MEMORIES);

      expect(() => {
        db.exec(SCHEMA_TABLES_SQL);
        migrateLocalSchema(db);
        db.exec(SCHEMA_INDEXES_SQL);
      }).not.toThrow();

      expect(columns(db, 'memories')).toContain('scope');
    });

    it('the correct order also works on a brand new database', () => {
      const db = openDb('fresh.db');

      expect(() => {
        db.exec(SCHEMA_TABLES_SQL);
        migrateLocalSchema(db);
        db.exec(SCHEMA_INDEXES_SQL);
      }).not.toThrow();
    });
  });
});

/**
 * `contributors.kind` and `contributors.repo_path` — a contributor can be an AI session.
 *
 * Same class of break as `memories.scope`, and the reason the migration list exists: the
 * schema file describes a fresh database, and every database that already exists needs the
 * columns added. `idx_contributors_repo_path` is created on one of them, so an upgrade that
 * skipped the ALTER would fail at startup rather than quietly.
 */
describe('contributors gains kind and repo_path', () => {
  let dir: string;
  const open: Database.Database[] = [];

  /** `contributors` as it shipped in v0.3.0 — a person, and nothing else. */
  const OLD_CONTRIBUTORS = `
    CREATE TABLE contributors (
      id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      name TEXT NOT NULL,
      email TEXT,
      skills TEXT NOT NULL DEFAULT '[]',
      role TEXT NOT NULL,
      bandwidth_hours_per_week REAL NOT NULL DEFAULT 20,
      availability TEXT NOT NULL DEFAULT 'available',
      last_active_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );`;

  const columns = (db: Database.Database, table: string) =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'chronicle-contrib-')); });
  afterEach(() => {
    while (open.length) open.pop()?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const oldDb = () => {
    const db = new Database(join(dir, 'chronicle.db'));
    applyConcurrencyPragmas(db);
    open.push(db);
    db.exec(OLD_CONTRIBUTORS);
    return db;
  };

  it('adds both columns to a database that predates them', () => {
    const db = oldDb();
    expect(columns(db, 'contributors')).not.toContain('kind');

    migrateLocalSchema(db);

    expect(columns(db, 'contributors')).toContain('kind');
    expect(columns(db, 'contributors')).toContain('repo_path');
  });

  it('defaults every existing contributor to a person', () => {
    const db = oldDb();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO contributors (id, project, name, skills, role, last_active_at, created_at)
       VALUES ('c1', 'api', 'Ada', '[]', 'builder', ?, ?)`,
    ).run(now, now);

    migrateLocalSchema(db);

    const row = db.prepare(`SELECT kind, repo_path FROM contributors WHERE id = 'c1'`)
      .get() as { kind: string; repo_path: string | null };
    expect(row.kind).toBe('human');
    expect(row.repo_path).toBeNull();
  });

  it('is idempotent', () => {
    const db = oldDb();
    migrateLocalSchema(db);
    expect(migrateLocalSchema(db)).toEqual([]);
  });

  it('lets the index on the new column be created afterwards', () => {
    // The exact failure mode from ADR-018: the index went in before the column existed.
    // Asserted on the one index that touches a new column rather than on the whole block,
    // which indexes tables this fixture deliberately does not have.
    const db = oldDb();
    const index = 'CREATE INDEX IF NOT EXISTS idx_contributors_repo_path ON contributors(repo_path);';
    expect(() => db.exec(index)).toThrow(/no such column/);

    migrateLocalSchema(db);
    expect(() => db.exec(index)).not.toThrow();
  });
});

/**
 * EDR-005 — `prompt_log_buffer.analysed_at`.
 *
 * The prompt-history lifecycle needs to know which staged rows distillation has already read. Added
 * to the schema file alone it would never reach a database that already exists, and every clone that
 * has ever logged a prompt is such a database.
 */
describe('migrateLocalSchema — prompt_log_buffer.analysed_at', () => {
  let dir: string;
  const open: Database.Database[] = [];

  /** `prompt_log_buffer` as it existed before EDR-005 — push lifecycle only, no `analysed_at`. */
  const OLD_BUFFER = `
    CREATE TABLE prompt_log_buffer (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      team_id TEXT NOT NULL,
      project TEXT,
      pattern TEXT NOT NULL,
      outcome TEXT NOT NULL DEFAULT 'neutral',
      category TEXT NOT NULL DEFAULT 'general',
      tags TEXT NOT NULL DEFAULT '[]',
      share_content INTEGER NOT NULL DEFAULT 0,
      raw_content TEXT,
      logged_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
    );`;

  const columns = (db: Database.Database, table: string) =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'chronicle-buffer-')); });
  afterEach(() => {
    while (open.length) open.pop()?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const oldDb = () => {
    const db = new Database(join(dir, 'chronicle.db'));
    applyConcurrencyPragmas(db);
    open.push(db);
    db.exec(OLD_BUFFER);
    return db;
  };

  it('adds analysed_at to a buffer that predates the lifecycle', () => {
    const db = oldDb();
    expect(columns(db, 'prompt_log_buffer')).not.toContain('analysed_at');

    migrateLocalSchema(db);

    expect(columns(db, 'prompt_log_buffer')).toContain('analysed_at');
  });

  it('leaves an already-staged row valid, and reads as unanalysed', () => {
    const db = oldDb();
    db.prepare(
      `INSERT INTO prompt_log_buffer (id, user_id, team_id, pattern, tags, logged_at)
       VALUES ('p1', 'u1', 't1', 'something older than the lifecycle', '[]', ?)`,
    ).run(new Date().toISOString());

    migrateLocalSchema(db);

    const row = db.prepare(`SELECT pattern, status, analysed_at FROM prompt_log_buffer WHERE id = 'p1'`)
      .get() as { pattern: string; status: string; analysed_at: string | null };
    // NULL is the accurate answer for a row nothing has analysed, which is why the column has no
    // default. The row keeps its data and its push status.
    expect(row.analysed_at).toBeNull();
    expect(row.status).toBe('pending');
    expect(row.pattern).toBe('something older than the lifecycle');
  });

  it('is idempotent', () => {
    const db = oldDb();
    migrateLocalSchema(db);
    expect(migrateLocalSchema(db)).toEqual([]);
  });
});
