import { describe, it, expect } from 'vitest';
import { MemoryService } from '../../../src/services/memory-service.js';
import type { MemoryRepository, RecallQuery, MemorySearchResult } from '../../../src/ports/repositories/memory-repository.js';
import type { IdGenerator } from '../../../src/ports/gateways/id-generator.js';
import type { Clock } from '../../../src/ports/gateways/clock.js';
import { createMemory } from '../../../src/domain/entities/memory.js';
import { REINFORCEMENT_BOOSTS } from '../../../src/domain/types.js';
import type { Memory } from '../../../src/domain/entities/memory.js';
import type { Embedding, StorageTier } from '../../../src/domain/types.js';
import type { EmbeddingGateway } from '../../../src/ports/gateways/embedding-gateway.js';
import { tokenize } from '../../../src/shared/text.js';

// ── Fakes ──────────────────────────────────────────────────────────────────

class FakeMemoryRepo implements MemoryRepository {
  private store = new Map<string, Memory>();

  create(id: string, input: Parameters<MemoryRepository['create']>[1]): Memory {
    const m = createMemory(id, input);
    this.store.set(id, m);
    return m;
  }
  findById(id: string): Memory | undefined { return this.store.get(id); }
  findNeedingEmbedding(modelId: string, limit: number): Memory[] {
    return [...this.store.values()]
      .filter(m => !m.embedding || m.embeddingModel !== modelId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(0, limit);
  }
  /**
   * Mirrors the adapter's candidate stage, deliberately and not conveniently.
   *
   * It was a whole-string `content.includes(query)` match, which is not what the SQL does: the
   * adapter ORs one condition per content word and orders by weight. A fake that matches more
   * narrowly than the real query would let the service's ranking look correct against
   * candidates production never produces — `.claude/ledger.md`, "a test double that is more
   * convenient than reality tests the double".
   */
  recall(query: RecallQuery): MemorySearchResult[] {
    const words = tokenize(query.query);
    const hasText = query.query.trim().length > 0;
    if (hasText && words.length === 0) return [];
    return [...this.store.values()]
      .filter(m => !query.project || m.project === query.project)
      // The adapter ANDs `scope IN (...)` when scopes are given (sqlite-memory-repository.ts
      // §recall). A double that ignored it would let a scoped query see rows production hides,
      // and the scope split is the thing recallScoped exists to get right.
      .filter(m => !query.scopes || query.scopes.length === 0 || query.scopes.includes(m.scope))
      .filter(m => words.length === 0 || words.some(w =>
        m.content.toLowerCase().includes(w) || m.tags.some(t => t.toLowerCase().includes(w))))
      .sort((a, b) => b.weight - a.weight)
      .slice(0, query.limit ?? 10)
      .map(m => ({ memory: m, score: m.weight }));
  }
  update(m: Memory): void { this.store.set(m.id, m); }
  updateMany(ms: readonly Memory[]): void { for (const m of ms) this.store.set(m.id, m); }
  /**
   * Mirrors the adapter's set-based decay, using the same formula as EDR-001.
   * A fake that decayed differently would verify the service against behaviour nothing has.
   */
  promoteTier(fromTier: StorageTier, toTier: StorageTier, minAccess: number): number {
    let changed = 0;
    for (const m of [...this.store.values()]) {
      if (m.tier !== fromTier || m.accessCount < minAccess) continue;
      this.store.set(m.id, { ...m, tier: toTier });
      changed++;
    }
    return changed;
  }
  decayOlderThan(cutoff: string, now: string): number {
    let changed = 0;
    for (const m of [...this.store.values()]) {
      if (m.decayRate <= 0 || m.tier === 'core' || m.lastAccessedAt >= cutoff) continue;
      const days = (new Date(now).getTime() - new Date(m.lastAccessedAt).getTime()) / 86400000;
      this.store.set(m.id, { ...m, weight: m.weight * Math.exp(-m.decayRate * days) });
      changed++;
    }
    return changed;
  }
  delete(id: string, _reason: string): boolean { return this.store.delete(id); }
  findForDecay(olderThan: string): Memory[] {
    return [...this.store.values()].filter(
      m => m.tier !== 'core' && m.lastAccessedAt < olderThan
    );
  }
  findForPromotion(tier: StorageTier, minAccess: number): Memory[] {
    return [...this.store.values()].filter(m => m.tier === tier && m.accessCount >= minAccess);
  }
  count(criteria?: { tier?: StorageTier }): number {
    if (!criteria?.tier) return this.store.size;
    return [...this.store.values()].filter(m => m.tier === criteria.tier).length;
  }
  attachEmbedding(id: string, embedding: Embedding, modelId: string): void {
    const m = this.store.get(id);
    if (m) this.store.set(id, { ...m, embedding, embeddingModel: modelId });
  }
}

const fakeIdGen: IdGenerator = {
  memoryId: () => 'mem_test',
  triggerId: () => 'trig_test',
  sessionId: () => 'sess_test',
};

const fakeClock: Clock = {
  now: () => '2026-01-01T00:00:00.000Z',
  nowDate: () => new Date('2026-01-01'),
  daysBetween: (from, to) => (new Date(to).getTime() - new Date(from).getTime()) / 86400000,
};

// ── Tests ──────────────────────────────────────────────────────────────────

describe('MemoryService.remember', () => {
  it('creates and stores a memory, returns it', () => {
    const repo = new FakeMemoryRepo();
    const svc = new MemoryService(repo, fakeIdGen, fakeClock);
    const m = svc.remember({ content: 'use pnpm not npm', memoryType: 'procedural' });
    expect(m.id).toBe('mem_test');
    expect(m.content).toBe('use pnpm not npm');
    expect(repo.findById('mem_test')).toBeDefined();
  });
});

describe('MemoryService.recall', () => {
  it('returns matching memories', () => {
    const repo = new FakeMemoryRepo();
    // Seed directly so IDs are unique
    repo.create('m1', { content: 'use tailwind for styling', memoryType: 'semantic' });
    repo.create('m2', { content: 'use postgres for the DB', memoryType: 'semantic' });
    const svc = new MemoryService(repo, fakeIdGen, fakeClock);
    const results = svc.recall({ query: 'tailwind' });
    expect(results).toHaveLength(1);
    expect(results[0]?.content).toContain('tailwind');
  });

  it('returns empty array when no match', () => {
    const repo = new FakeMemoryRepo();
    const svc = new MemoryService(repo, fakeIdGen, fakeClock);
    expect(svc.recall({ query: 'nonexistent' })).toEqual([]);
  });
});

/**
 * Ranking, which recall did not have.
 *
 * The adapter selects candidates and the service orders them. Before this, the order was the
 * adapter's `weight DESC` and the query was never consulted, so a memory matching one word of
 * three outranked one matching all three whenever it weighed more. Measured over a labelled
 * corpus that was MRR 0.26 (docs/evidence/recall-experiment.json, `keyword`).
 */
describe('MemoryService.recall ranks by relevance', () => {
  const seeded = (): FakeMemoryRepo => {
    const repo = new FakeMemoryRepo();
    // The heavy memory shares exactly one word with the query; the light one has all three.
    repo.update({
      ...repo.create('heavy', { content: 'terraform is the tool we use here', memoryType: 'semantic' }),
      weight: 0.99,
    });
    repo.update({
      ...repo.create('light', { content: 'terraform state locking uses a dynamodb table', memoryType: 'semantic' }),
      weight: 0.05,
    });
    return repo;
  };

  it('puts the fuller match first even when it weighs far less', () => {
    const svc = new MemoryService(seeded(), fakeIdGen, fakeClock);
    const out = svc.recall({ query: 'terraform state locking' });
    expect(out[0]?.id).toBe('light');
  });

  it('applies the limit after ranking, not before', () => {
    // The defect this pins: truncating in SQL by weight discards the best match before anything
    // has scored it, so a limit of 1 returned the wrong memory however good the ranker was.
    const svc = new MemoryService(seeded(), fakeIdGen, fakeClock);
    const out = svc.recall({ query: 'terraform state locking', limit: 1 });
    expect(out).toHaveLength(1);
    expect(out[0]?.id).toBe('light');
  });

  it('returns nothing for a query made only of stop words', () => {
    const svc = new MemoryService(seeded(), fakeIdGen, fakeClock);
    expect(svc.recall({ query: 'what is it that we should do about this' })).toEqual([]);
  });

  it('still returns everything in scope for an empty query', () => {
    // `session start` and `distill` both recall with an empty query, meaning "no text filter".
    // That must keep working: an empty query is not a query with no content words.
    const svc = new MemoryService(seeded(), fakeIdGen, fakeClock);
    expect(svc.recall({ query: '' })).toHaveLength(2);
  });

  it('drops a candidate that matched a word but scores nothing against the query', () => {
    const repo = new FakeMemoryRepo();
    repo.create('a', { content: 'the retry storm took the service down', memoryType: 'episodic' });
    repo.create('b', { content: 'the job queue retries with backoff', memoryType: 'architectural' });
    const svc = new MemoryService(repo, fakeIdGen, fakeClock);
    const out = svc.recall({ query: 'retry storm' });
    expect(out[0]?.id).toBe('a');
  });
});

describe('MemoryService.forget', () => {
  it('removes memory from store', () => {
    const repo = new FakeMemoryRepo();
    repo.create('m1', { content: 'test', memoryType: 'episodic' });
    const svc = new MemoryService(repo, fakeIdGen, fakeClock);
    svc.forget('m1', 'no longer relevant');
    expect(repo.findById('m1')).toBeUndefined();
  });
});

describe('MemoryService.reinforce', () => {
  it('boosts weight correctly', () => {
    const repo = new FakeMemoryRepo();
    repo.create('m1', { content: 'test', memoryType: 'episodic' });
    const svc = new MemoryService(repo, fakeIdGen, fakeClock);
    const original = repo.findById('m1')!;
    const boosted = svc.reinforce('m1', 'RECALL_HIT');
    const expected = original.weight + REINFORCEMENT_BOOSTS.RECALL_HIT * (1 - original.weight);
    expect(boosted.weight).toBeCloseTo(expected);
    expect(boosted.accessCount).toBe(1);
  });

  it('throws when memory not found', () => {
    const repo = new FakeMemoryRepo();
    const svc = new MemoryService(repo, fakeIdGen, fakeClock);
    expect(() => svc.reinforce('nonexistent', 'RECALL_HIT')).toThrow();
  });
});

describe('MemoryService.applyDecay', () => {
  it('decays old non-core memories', () => {
    const repo = new FakeMemoryRepo();
    // Fix: set lastAccessedAt 10 days before the fake clock's "now" (2026-01-01)
    const tenDaysAgo = new Date(new Date('2026-01-01').getTime() - 10 * 86400000).toISOString();
    const m = createMemory('m_old', { content: 'old episodic', memoryType: 'episodic' });
    repo.update({ ...m, lastAccessedAt: tenDaysAgo });

    const svc = new MemoryService(repo, fakeIdGen, fakeClock);
    // findForDecay cutoff: 7 days before fake now
    const count = svc.applyDecay();
    expect(count).toBe(1);
    const decayed = repo.findById('m_old')!;
    expect(decayed.weight).toBeLessThan(m.weight);
  });

  it('does not decay core memories', () => {
    const repo = new FakeMemoryRepo();
    repo.create('m_core', { content: 'core', memoryType: 'procedural' }); // tier=core
    const svc = new MemoryService(repo, fakeIdGen, fakeClock);
    const count = svc.applyDecay();
    expect(count).toBe(0);
  });
});

describe('MemoryService.evaluateTierPromotions', () => {
  it('promotes buffer memories with sufficient access count', () => {
    const repo = new FakeMemoryRepo();
    const m = createMemory('m_promo', { content: 'x', memoryType: 'episodic' });
    // Manually set accessCount to promotion threshold
    repo.update({ ...m, tier: 'buffer', accessCount: 5 });
    const svc = new MemoryService(repo, fakeIdGen, fakeClock);
    const count = svc.evaluateTierPromotions();
    expect(count).toBeGreaterThan(0);
    expect(repo.findById('m_promo')?.tier).toBe('working');
  });
});


// ── The vector half ────────────────────────────────────────────────────────

/**
 * A gateway whose vectors are a count over a tiny vocabulary, so cosine is meaningful and
 * predictable, and which records how it was called.
 *
 * Both halves matter. The counts make "did fusion reorder anything" an assertion rather than a
 * hope, and the call log is what distinguishes embedding a memory as a PASSAGE from embedding it
 * as a QUERY — a distinction with no visible symptom in a fake that does not record it, and a
 * real one in BGE, where the query side carries a "query: " prefix the passage side does not.
 */
const VOCAB = ['rounding', 'money', 'total', 'invoice', 'cents', 'drift'];
class CountingEmbeddings implements EmbeddingGateway {
  readonly modelId: string;
  readonly singles: string[] = [];
  readonly batches: string[][] = [];
  constructor(opts: { modelId?: string; available?: boolean; throwOnGenerate?: boolean } = {}) {
    this.modelId = opts.modelId ?? 'counting-v1';
    this.up = opts.available ?? true;
    this.boom = opts.throwOnGenerate ?? false;
  }
  private readonly up: boolean;
  private readonly boom: boolean;
  async available(): Promise<boolean> { return this.up; }
  async generate(text: string): Promise<Embedding> {
    this.singles.push(text);
    if (this.boom) throw new Error('model exploded');
    return this.vec(text);
  }
  async generateBatch(texts: string[]): Promise<Embedding[]> {
    this.batches.push([...texts]);
    if (this.boom) throw new Error('model exploded');
    return texts.map(t => this.vec(t));
  }
  cosineSimilarity(a: Embedding, b: Embedding): number {
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) { dot += a[i]! * b[i]!; na += a[i]! ** 2; nb += b[i]! ** 2; }
    return na === 0 || nb === 0 ? 0 : dot / (Math.sqrt(na) * Math.sqrt(nb));
  }
  private vec(text: string): Embedding {
    const lower = text.toLowerCase();
    return VOCAB.map(w => lower.split(w).length - 1);
  }
}

describe('MemoryService.recallScoped', () => {
  /**
   * The regression this method exists for.
   *
   * `chronicle recall` ran one query per scope and merged the two lists with
   * `sort((a, b) => b.weight - a.weight)`. That is the pre-ranking behaviour — the one measured at
   * MRR 0.26 — reinstated one layer above the ranker that replaced it: the service computed a
   * relevance order and the tool threw it away. The two memories below are built so the two
   * orders disagree, which is the only way a test can tell them apart.
   *
   * Reverting `recallScoped`'s final rank to a weight sort turns this red, which is the check
   * that makes it a test rather than a comment.
   */
  it('ranks the union by relevance, not by weight', async () => {
    const repo = new FakeMemoryRepo();
    // Heavy, and answers one word of the query — it must share a word, or the lexical gate
    // excludes it and the two orders never meet.
    repo.update({
      ...createMemory('m_heavy', { content: 'invoice total numbering convention', memoryType: 'semantic', project: 'p' }),
      weight: 0.95,
    });
    // Light, and answers all of it — and in the other scope, so it only meets the first one
    // after the merge, which is exactly where the ordering was being decided by weight.
    repo.update({
      ...createMemory('m_light', { content: 'round money once on the invoice total', memoryType: 'semantic', scope: 'person' }),
      weight: 0.10,
    });
    const svc = new MemoryService(repo, fakeIdGen, fakeClock);

    const out = await svc.recallScoped({ query: 'round money total', project: 'p' });

    expect(out.memories.map(m => m.id)).toEqual(['m_light', 'm_heavy']);
    expect(out.method).toBe('lexical');
  });

  it('does not hide a person-scoped memory behind the project filter', async () => {
    const repo = new FakeMemoryRepo();
    repo.create('m_person', { content: 'i prefer early returns', memoryType: 'semantic', scope: 'person' });
    const svc = new MemoryService(repo, fakeIdGen, fakeClock);

    // A person memory is about the developer, not the repository, so it carries no project. If
    // the project predicate reached it, it would be invisible from every repository at once.
    const out = await svc.recallScoped({ query: 'early returns', project: 'some/repo' });

    expect(out.memories.map(m => m.id)).toEqual(['m_person']);
  });

  it('searches only the scope it is given', async () => {
    const repo = new FakeMemoryRepo();
    repo.create('m_proj', { content: 'rounding rule', memoryType: 'semantic', project: 'p' });
    repo.create('m_pers', { content: 'rounding preference', memoryType: 'semantic', scope: 'person' });
    const svc = new MemoryService(repo, fakeIdGen, fakeClock);

    const both = await svc.recallScoped({ query: 'rounding', project: 'p' });
    const personOnly = await svc.recallScoped({ query: 'rounding', project: 'p', scopes: ['person'] });

    expect(both.memories.map(m => m.id).sort()).toEqual(['m_pers', 'm_proj']);
    expect(personOnly.memories.map(m => m.id)).toEqual(['m_pers']);
  });
});

describe('MemoryService.embed', () => {
  it('does nothing and says so when there is no gateway', async () => {
    const repo = new FakeMemoryRepo();
    const m = repo.create('m1', { content: 'rounding money', memoryType: 'semantic' });
    const svc = new MemoryService(repo, fakeIdGen, fakeClock);

    expect(await svc.embed(m.id, m.content)).toBe(false);
    expect(repo.findById('m1')?.embedding).toBeUndefined();
  });

  it('stores the vector together with the name of the space it is in', async () => {
    const repo = new FakeMemoryRepo();
    const gw = new CountingEmbeddings({ modelId: 'counting-v7' });
    const m = repo.create('m1', { content: 'rounding money total', memoryType: 'semantic' });
    const svc = new MemoryService(repo, fakeIdGen, fakeClock, gw);

    expect(await svc.embed(m.id, m.content)).toBe(true);
    const stored = repo.findById('m1')!;
    expect(stored.embedding).toBeDefined();
    // The pair, not the vector alone. A vector whose space is unnamed is one a reader cannot
    // tell is foreign, so it would be compared.
    expect(stored.embeddingModel).toBe('counting-v7');
  });

  it('embeds a memory through the passage side, never the query side', async () => {
    const repo = new FakeMemoryRepo();
    const gw = new CountingEmbeddings();
    const m = repo.create('m1', { content: 'rounding money', memoryType: 'semantic' });
    const svc = new MemoryService(repo, fakeIdGen, fakeClock, gw);

    await svc.embed(m.id, m.content);

    // generateBatch is the passage side; generate is the query side and prefixes "query: " in
    // the real gateway. A memory embedded through the wrong one lands somewhere slightly else,
    // and then which code path happened to embed it decides the ranking.
    expect(gw.batches).toEqual([['rounding money']]);
    expect(gw.singles).toEqual([]);
  });

  it('reports a failed embed rather than throwing, so a write is never lost to it', async () => {
    const repo = new FakeMemoryRepo();
    const gw = new CountingEmbeddings({ throwOnGenerate: true });
    const m = repo.create('m1', { content: 'rounding money', memoryType: 'semantic' });
    const svc = new MemoryService(repo, fakeIdGen, fakeClock, gw);

    await expect(svc.embed(m.id, m.content)).resolves.toBe(false);
    expect(repo.findById('m1')).toBeDefined();
  });
});

describe('MemoryService.backfillEmbeddings', () => {
  const seed = (repo: FakeMemoryRepo, n: number) => {
    for (let i = 0; i < n; i++) {
      repo.create(`m${i}`, { content: `rounding money total ${i}`, memoryType: 'semantic' });
    }
  };

  it('embeds what has no vector', async () => {
    const repo = new FakeMemoryRepo();
    seed(repo, 3);
    const svc = new MemoryService(repo, fakeIdGen, fakeClock, new CountingEmbeddings());

    expect(await svc.backfillEmbeddings(10)).toBe(3);
    expect(await svc.backfillEmbeddings(10)).toBe(0);
  });

  it('treats a vector from another model as missing, not as present', async () => {
    const repo = new FakeMemoryRepo();
    seed(repo, 1);
    // A store embedded by a gateway that has since been replaced — ADR-017 makes installing and
    // removing fastembed both normal, so this is a state that happens, not a hypothetical.
    await new MemoryService(repo, fakeIdGen, fakeClock, new CountingEmbeddings({ modelId: 'old-model' }))
      .backfillEmbeddings(10);
    expect(repo.findById('m0')?.embeddingModel).toBe('old-model');

    const moved = new MemoryService(repo, fakeIdGen, fakeClock, new CountingEmbeddings({ modelId: 'new-model' }));

    expect(await moved.backfillEmbeddings(10)).toBe(1);
    expect(repo.findById('m0')?.embeddingModel).toBe('new-model');
  });

  it('stops at the limit, so one session start cannot embed an entire store', async () => {
    const repo = new FakeMemoryRepo();
    seed(repo, 25);
    const svc = new MemoryService(repo, fakeIdGen, fakeClock, new CountingEmbeddings());

    expect(await svc.backfillEmbeddings(10)).toBe(10);
    expect(await svc.backfillEmbeddings(10)).toBe(10);
    expect(await svc.backfillEmbeddings(10)).toBe(5);
  });

  it('never rejects, because the caller does not hold the promise', async () => {
    // It is called as `void svc.backfillEmbeddings(n)` from session start, so a rejection is an
    // unhandled rejection. The suite found this for real by closing its database while a pass
    // was in flight: "The database connection is not open" crossed the test boundary.
    const repo = new FakeMemoryRepo();
    seed(repo, 1);
    const exploding = Object.assign(Object.create(Object.getPrototypeOf(repo) as object), repo, {
      findNeedingEmbedding: () => { throw new Error('the database connection is not open'); },
    }) as MemoryRepository;
    const svc = new MemoryService(exploding, fakeIdGen, fakeClock, new CountingEmbeddings());

    await expect(svc.backfillEmbeddings(10)).resolves.toBe(0);
  });

  it('does nothing when the gateway cannot run', async () => {
    const repo = new FakeMemoryRepo();
    seed(repo, 2);
    const svc = new MemoryService(repo, fakeIdGen, fakeClock, new CountingEmbeddings({ available: false }));

    expect(await svc.backfillEmbeddings(10)).toBe(0);
    expect(repo.findById('m0')?.embedding).toBeUndefined();
  });
});

describe('MemoryService hybrid ranking', () => {
  /** Two memories, both reachable lexically, with a full set of current vectors. */
  const covered = async (gw: CountingEmbeddings) => {
    const repo = new FakeMemoryRepo();
    repo.update({
      ...createMemory('m_words', { content: 'rounding of money', memoryType: 'semantic', project: 'p' }),
      weight: 0.9,
    });
    repo.update({
      ...createMemory('m_meaning', { content: 'money rounding total invoice cents drift', memoryType: 'semantic', project: 'p' }),
      weight: 0.1,
    });
    const svc = new MemoryService(repo, fakeIdGen, fakeClock, gw);
    await svc.backfillEmbeddings(10);
    return { repo, svc };
  };

  it('says why it fell back when no gateway is wired in', async () => {
    const repo = new FakeMemoryRepo();
    repo.create('m1', { content: 'rounding money', memoryType: 'semantic', project: 'p' });
    const svc = new MemoryService(repo, fakeIdGen, fakeClock);

    const out = await svc.recallScoped({ query: 'rounding', project: 'p', semantic: true });

    expect(out).toMatchObject({ method: 'lexical', reason: 'no-gateway' });
    expect(out.memories).toHaveLength(1);
  });

  it('says why it fell back when the gateway cannot run', async () => {
    const repo = new FakeMemoryRepo();
    repo.create('m1', { content: 'rounding money', memoryType: 'semantic', project: 'p' });
    const svc = new MemoryService(repo, fakeIdGen, fakeClock, new CountingEmbeddings({ available: false }));

    const out = await svc.recallScoped({ query: 'rounding', project: 'p', semantic: true });

    expect(out).toMatchObject({ method: 'lexical', reason: 'unavailable' });
  });

  /**
   * Partial coverage is refused rather than used, and this is the load-bearing case.
   *
   * An id absent from the vector ranking receives no contribution from it under fusion, so
   * partial coverage does not degrade the order evenly — it penalises precisely the memories
   * that have not been embedded yet, which are the newest ones. "Newest is ranked worst until a
   * background pass reaches it" is a defect with no symptom a reader could attribute.
   */
  it('refuses to fuse when any candidate has no current vector', async () => {
    const gw = new CountingEmbeddings();
    const { repo, svc } = await covered(gw);
    repo.create('m_fresh', { content: 'rounding money just now', memoryType: 'semantic', project: 'p' });

    const out = await svc.recallScoped({ query: 'rounding money', project: 'p', semantic: true });

    expect(out).toMatchObject({ method: 'lexical', reason: 'incomplete-coverage' });
    expect(out.memories.map(m => m.id)).toContain('m_fresh');
  });

  it('fuses the two rankings when every candidate has a current vector', async () => {
    const gw = new CountingEmbeddings();
    const { svc } = await covered(gw);

    const out = await svc.recallScoped({ query: 'money rounding total cents', project: 'p', semantic: true });

    expect(out.method).toBe('hybrid');
    expect(out.reason).toBeUndefined();
    // One embed for the whole call, and it is the query — the corpus side was paid for at write
    // time, which is the entire reason this path is affordable.
    expect(gw.singles).toEqual(['money rounding total cents']);
    expect(out.memories.map(m => m.id)).toContain('m_meaning');
  });

  /**
   * The property that makes this path safe to turn on.
   *
   * Fusion REORDERS the lexical candidate set and cannot extend it, so a query sharing no word
   * with any memory still returns nothing. A pure vector search has no such property: it scores
   * every pair of unrelated texts above zero and will always hand back its nearest neighbours,
   * however far away they are. That is the measured reason vectors are not the default.
   */
  it('cannot return a memory the word filter excluded', async () => {
    const gw = new CountingEmbeddings();
    const { svc } = await covered(gw);

    const out = await svc.recallScoped({ query: 'xylophone quantum', project: 'p', semantic: true });

    expect(out.memories).toEqual([]);
  });

  it('does not reach for a model when there is no query text to embed', async () => {
    const gw = new CountingEmbeddings();
    const { svc } = await covered(gw);
    gw.singles.length = 0;

    const out = await svc.recallScoped({ query: '   ', project: 'p', semantic: true });

    expect(out).toMatchObject({ method: 'lexical', reason: 'empty-query' });
    expect(gw.singles).toEqual([]);
  });
});
