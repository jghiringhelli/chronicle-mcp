import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { SqliteMemoryRepository } from '../../../src/adapters/repositories/sqlite-memory-repository.js';
import { SCHEMA_SQL } from '../../../src/infrastructure/db/schema.js';

// Use in-memory SQLite for integration tests — no file I/O
function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.exec(SCHEMA_SQL);
  return db;
}

describe('SqliteMemoryRepository', () => {
  let db: Database.Database;
  let repo: SqliteMemoryRepository;

  beforeEach(() => {
    db = makeDb();
    repo = new SqliteMemoryRepository(db);
  });

  it('creates and retrieves a memory by id', () => {
    const m = repo.create('mem_1', { content: 'use pnpm', memoryType: 'procedural' });
    expect(m.id).toBe('mem_1');
    const found = repo.findById('mem_1');
    expect(found).toBeDefined();
    expect(found?.content).toBe('use pnpm');
    expect(found?.tier).toBe('core'); // procedural default
  });

  it('returns undefined for missing id', () => {
    expect(repo.findById('nonexistent')).toBeUndefined();
  });

  it('updates weight and access count', () => {
    repo.create('mem_2', { content: 'test', memoryType: 'episodic' });
    const m = repo.findById('mem_2')!;
    repo.update({ ...m, weight: 0.9, accessCount: 5 });
    const updated = repo.findById('mem_2')!;
    expect(updated.weight).toBeCloseTo(0.9);
    expect(updated.accessCount).toBe(5);
  });

  it('deletes a memory', () => {
    repo.create('mem_3', { content: 'gone', memoryType: 'episodic' });
    repo.delete('mem_3', 'test cleanup');
    expect(repo.findById('mem_3')).toBeUndefined();
  });

  it('recalls by keyword match', () => {
    repo.create('mem_4', { content: 'tailwind styling system', memoryType: 'semantic' });
    repo.create('mem_5', { content: 'postgres database choice', memoryType: 'semantic' });
    const results = repo.recall({ query: 'tailwind', limit: 5 });
    expect(results).toHaveLength(1);
    expect(results[0]?.memory.content).toContain('tailwind');
  });

  /**
   * Candidate selection, which is all `recall` does here — the ordering is the service's job
   * (MemoryService.recall). These tests cover the one thing the adapter decides: which rows are
   * even eligible.
   */
  describe('candidate selection', () => {
    beforeEach(() => {
      repo.create('cand_1', { content: 'terraform state locking uses a dynamodb table', memoryType: 'architectural' });
      repo.create('cand_2', { content: 'the job queue retries with exponential backoff', memoryType: 'architectural' });
      repo.create('cand_3', { content: 'the modal keeps focus inside itself', memoryType: 'procedural', tags: ['accessibility'] });
    });

    it('returns nothing for a query whose words are all stop words', () => {
      // The shipped behaviour ORed one LIKE per word with no stop word handling, so "what is
      // the capital of France" matched nearly every row through `is` and `of`. Two of three
      // out-of-scope queries in the labelled corpus came back with a full page of results.
      expect(repo.recall({ query: 'what is it that we should do about this', limit: 10 })).toEqual([]);
    });

    it('ignores the stop words around a content word', () => {
      const results = repo.recall({ query: 'what do we do about the terraform state', limit: 10 });
      expect(results.map(r => r.memory.id)).toContain('cand_1');
    });

    it('matches a tag as well as the content', () => {
      const results = repo.recall({ query: 'accessibility', limit: 10 });
      expect(results.map(r => r.memory.id)).toContain('cand_3');
    });

    it('treats an empty query as no text filter, not as an unanswerable one', () => {
      // `session start` and `distill` recall with an empty query to mean "everything in scope".
      // An empty query and a query with no content words must not collapse into one case.
      const results = repo.recall({ query: '', limit: 10 });
      expect(results.length).toBeGreaterThanOrEqual(3);
    });

    it('does not match a word that appears nowhere', () => {
      expect(repo.recall({ query: 'bluetooth pairing', limit: 10 })).toEqual([]);
    });
  });

  it('finds memories for decay (non-core, old)', () => {
    const old = new Date(Date.now() - 10 * 86400000).toISOString();
    const m = repo.create('mem_6', { content: 'old episodic', memoryType: 'episodic' });
    repo.update({ ...m, lastAccessedAt: old });
    const toDecay = repo.findForDecay(new Date(Date.now() - 7 * 86400000).toISOString());
    expect(toDecay.some(x => x.id === 'mem_6')).toBe(true);
  });

  it('does not include core memories in decay candidates', () => {
    repo.create('mem_7', { content: 'procedural core', memoryType: 'procedural' });
    const toDecay = repo.findForDecay(new Date().toISOString());
    expect(toDecay.some(x => x.id === 'mem_7')).toBe(false);
  });

  it('finds memories for tier promotion', () => {
    const m = repo.create('mem_8', { content: 'accessed often', memoryType: 'episodic' });
    repo.update({ ...m, tier: 'buffer', accessCount: 5 });
    const candidates = repo.findForPromotion('buffer', 3);
    expect(candidates.some(x => x.id === 'mem_8')).toBe(true);
  });

  it('counts memories by tier', () => {
    repo.create('mem_9',  { content: 'a', memoryType: 'episodic' });
    repo.create('mem_10', { content: 'b', memoryType: 'procedural' }); // core
    expect(repo.count({ tier: 'buffer' })).toBe(1);
    expect(repo.count({ tier: 'core'   })).toBe(1);
    expect(repo.count()).toBe(2);
  });

  it('stores and serialises tags correctly', () => {
    repo.create('mem_11', { content: 'tagged', memoryType: 'semantic', tags: ['ts', 'node'] });
    const m = repo.findById('mem_11')!;
    expect(m.tags).toEqual(['ts', 'node']);
  });

  it('round-trips project and category', () => {
    repo.create('mem_12', {
      content: 'project mem', memoryType: 'semantic',
      project: 'chronicle', category: 'decision',
    });
    const m = repo.findById('mem_12')!;
    expect(m.project).toBe('chronicle');
    expect(m.category).toBe('decision');
  });
});

describe('SqliteMemoryRepository — vectors and the space they belong to', () => {
  let db: Database.Database;
  let repo: SqliteMemoryRepository;

  beforeEach(() => {
    db = makeDb();
    repo = new SqliteMemoryRepository(db);
  });

  it('stores the vector and its space as one pair', () => {
    repo.create('m1', { content: 'rounding', memoryType: 'semantic' });

    repo.attachEmbedding('m1', [0.1, 0.2, 0.3], 'bge-small-en-v1.5-onnx-q');

    const row = db.prepare('SELECT embedding, embedding_model FROM memories WHERE id = ?')
      .get('m1') as { embedding: Buffer; embedding_model: string };
    expect(row.embedding).toBeInstanceOf(Buffer);
    expect(row.embedding_model).toBe('bge-small-en-v1.5-onnx-q');
    expect(repo.findById('m1')?.embeddingModel).toBe('bge-small-en-v1.5-onnx-q');
  });

  it('round-trips the vector through the BLOB without losing it', () => {
    repo.create('m1', { content: 'rounding', memoryType: 'semantic' });
    repo.attachEmbedding('m1', [1, -0.5, 0.25], 'm');

    // Float32 is the storage format, so the values come back as Float32 can hold them. These
    // three are exact in binary32; a test using 0.1 would be asserting the rounding error.
    expect(repo.findById('m1')?.embedding).toEqual([1, -0.5, 0.25]);
  });

  describe('findNeedingEmbedding', () => {
    const seed = (id: string, created: string) => {
      const m = repo.create(id, { content: `content ${id}`, memoryType: 'semantic' });
      db.prepare('UPDATE memories SET created_at = ? WHERE id = ?').run(created, m.id);
    };

    it('finds a memory that was never embedded', () => {
      seed('m1', '2026-01-01T00:00:00Z');

      expect(repo.findNeedingEmbedding('current', 10).map(m => m.id)).toEqual(['m1']);
    });

    it('finds a memory whose vector is from a space no longer in use', () => {
      seed('m_null', '2026-01-01T00:00:00Z');
      seed('m_foreign', '2026-01-02T00:00:00Z');
      repo.attachEmbedding('m_foreign', [1, 0], 'a-model-we-no-longer-use');

      const pending = repo.findNeedingEmbedding('current', 10).map(m => m.id);

      expect(pending).toContain('m_null');
      expect(pending).toContain('m_foreign');
    });

    /**
     * The row shape only a migration can produce, and the SQL trap that would strand it.
     *
     * `embedding_model` was added after `embedding` (SCHEMA_VERSION 4), so a database that
     * already held vectors comes out of the migration with the vector set and the space NULL.
     * Written `embedding_model != ?`, that row matches neither disjunct — `NULL != 'current'` is
     * NULL, which is not true — so it is never found, never re-embedded, and
     * `recallHybrid`'s coverage check fails on it forever: meaning-ranking silently off, with
     * `incomplete-coverage` as the only symptom and nothing able to clear it. `IS NOT` compares
     * NULLs as values and finds it.
     *
     * Switching the query to `!=` turns this test red and leaves the rest of this block green,
     * which is the reason it is written against raw SQL instead of through `attachEmbedding`:
     * the repository cannot produce this state, and only the migration can.
     */
    it('finds a vector left without a space by the migration that added the column', () => {
      seed('m_premigration', '2026-01-01T00:00:00Z');
      db.prepare('UPDATE memories SET embedding = ?, embedding_model = NULL WHERE id = ?')
        .run(Buffer.from(new Float32Array([1, 0]).buffer), 'm_premigration');

      expect(repo.findNeedingEmbedding('current', 10).map(m => m.id)).toEqual(['m_premigration']);
    });

    it('skips a memory that already has a vector in the asked-for space', () => {
      seed('m1', '2026-01-01T00:00:00Z');
      repo.attachEmbedding('m1', [1, 0], 'current');

      expect(repo.findNeedingEmbedding('current', 10)).toEqual([]);
    });

    it('returns the oldest first and stops at the limit', () => {
      seed('m_new', '2026-03-01T00:00:00Z');
      seed('m_old', '2026-01-01T00:00:00Z');
      seed('m_mid', '2026-02-01T00:00:00Z');

      expect(repo.findNeedingEmbedding('current', 2).map(m => m.id)).toEqual(['m_old', 'm_mid']);
    });
  });

  it('drops the space name when an update drops the vector', () => {
    // A row claiming a space it has no vector in is a row `findNeedingEmbedding` has to guess
    // about. The pair moves together or not at all.
    repo.create('m1', { content: 'rounding', memoryType: 'semantic' });
    repo.attachEmbedding('m1', [1, 0], 'current');
    const withVector = repo.findById('m1')!;

    repo.update({ ...withVector, embedding: undefined, embeddingModel: 'current' });

    const row = db.prepare('SELECT embedding, embedding_model FROM memories WHERE id = ?')
      .get('m1') as { embedding: Buffer | null; embedding_model: string | null };
    expect(row.embedding).toBeNull();
    expect(row.embedding_model).toBeNull();
  });

  it('keeps the vector and its space across an unrelated update', () => {
    repo.create('m1', { content: 'rounding', memoryType: 'semantic' });
    repo.attachEmbedding('m1', [1, 0], 'current');
    const m = repo.findById('m1')!;

    repo.update({ ...m, weight: 0.42 });

    const after = repo.findById('m1')!;
    expect(after.weight).toBeCloseTo(0.42, 5);
    expect(after.embedding).toEqual([1, 0]);
    expect(after.embeddingModel).toBe('current');
  });
});
