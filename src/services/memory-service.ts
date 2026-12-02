/**
 * MemoryService — application-layer orchestration for memory operations.
 */

import type { MemoryRepository } from '../ports/repositories/memory-repository.js';
import type { RecallQuery } from '../ports/repositories/memory-repository.js';
import type { IdGenerator } from '../ports/gateways/id-generator.js';
import type { Clock } from '../ports/gateways/clock.js';
import type { EmbeddingGateway } from '../ports/gateways/embedding-gateway.js';
import type { Memory, CreateMemoryInput } from '../domain/entities/memory.js';
import { reinforceMemory } from '../domain/entities/memory.js';
import type { Embedding, MemoryScope, MemoryType, ProjectId, StorageTier } from '../domain/types.js';
import { REINFORCEMENT_BOOSTS } from '../domain/types.js';
import { lexicalScore, rankByScore, reciprocalRankFusion } from './recall-ranker.js';

/** Results returned when the caller does not ask for a number. Matches the MCP tool's default. */
const DEFAULT_RECALL_LIMIT = 20;

/**
 * How many candidates to score per result asked for.
 *
 * The SQL `LIMIT` runs before any scoring, so whatever it cuts is gone — asking for exactly
 * `limit` rows would hand the ranker a set already filtered by weight, which is the ordering the
 * ranking exists to replace. Ten gives the scorer real choice while keeping the worst case
 * bounded: at the default limit it scores 200 rows, which is a fraction of a millisecond of
 * string work and well inside the recall budget (spec §5 NFR-03).
 */
const CANDIDATE_MULTIPLIER = 10;

/**
 * Why a hybrid recall fell back to the lexical ranking alone.
 *
 * Reported rather than swallowed, because the two paths return different orders and a caller
 * that believes it got the vector ranking when it did not will attribute the difference to the
 * ranking instead of to its absence. `promote` already reports its `method` for the same reason
 * (ADR-028); this is that convention applied to recall.
 */
export type LexicalFallbackReason =
  /** No embedding gateway was wired in at all — the default install (ADR-017). */
  | 'no-gateway'
  /** A gateway is wired but cannot run: no model downloaded, failed import. */
  | 'unavailable'
  /** At least one candidate has no vector in the gateway's current space. */
  | 'incomplete-coverage'
  /** There is no query text to embed, so there is nothing for a vector ranking to rank. */
  | 'empty-query';

/** The outcome of {@link MemoryService.recallHybrid}, with which ranking actually produced it. */
export interface HybridRecall {
  memories: Memory[];
  method: 'lexical' | 'hybrid';
  reason?: LexicalFallbackReason;
}

/** What {@link MemoryService.recallScoped} searches. */
export interface ScopedRecallInput {
  query: string;
  /** The repository identity, for project-scoped memories. */
  project?: ProjectId;
  category?: string;
  memoryTypes?: MemoryType[];
  tiers?: StorageTier[];
  /** Which scopes to search. Omitted means project + person: this repo, and me anywhere. */
  scopes?: MemoryScope[];
  limit?: number;
  /** Fuse a vector ranking into the lexical one, when the gateway and the coverage allow it. */
  semantic?: boolean;
}

export class MemoryService {
  /**
   * @param repo - Memory storage
   * @param idGen - Identifier source
   * @param clock - Time source
   * @param embeddings - Optional vector gateway. Absent on a default install (ADR-017), which is
   *   why every path through this service must work without it: the lexical ranking is the
   *   product, and vectors are an opt-in second opinion on top of it.
   */
  constructor(
    private repo: MemoryRepository,
    private idGen: IdGenerator,
    private clock: Clock,
    private embeddings?: EmbeddingGateway,
  ) {}

  /**
   * Store a new memory.
   *
   * Deliberately still synchronous and deliberately does not embed. Writing a memory must not
   * wait on a model: the measured cost of one embed is ~45ms warm and the first one of a process
   * also pays the model load, and a `remember` that can be slow is a `remember` an agent learns
   * to skip. {@link embed} is the second half, called after this returns.
   *
   * @param input - Memory creation parameters
   * @returns Created memory
   */
  remember(input: CreateMemoryInput): Memory {
    const id = this.idGen.memoryId();
    return this.repo.create(id, input);
  }

  /**
   * Give one memory a vector in the current gateway's space.
   *
   * Best-effort by contract: returns false rather than throwing when there is no gateway, when
   * it cannot run, or when the embed itself fails. The caller is the write path, and a memory
   * that is stored but not yet vectorised is a normal, self-correcting state — the next
   * {@link backfillEmbeddings} picks it up. A memory lost because its vector failed would not be.
   *
   * @param id - The memory to embed
   * @param content - The text to embed, which must be the memory's stored content
   * @returns true when a vector was stored
   */
  async embed(id: string, content: string): Promise<boolean> {
    if (!this.embeddings) return false;
    try {
      if (!(await this.embeddings.available())) return false;
      // generateBatch, not generate, for a batch of one. The two are not interchangeable: BGE
      // asymmetric retrieval prefixes a QUERY with "query: " and leaves a passage bare, and
      // `FastEmbedGateway.generate` is the query side. A memory embedded through the query side
      // and the same memory embedded through `backfillEmbeddings` would land in slightly
      // different places, so which path happened to run would decide the ranking.
      const [vector] = await this.embeddings.generateBatch([content]);
      if (!vector) return false;
      // modelId is read AFTER generating, never before: a composite gateway only knows which
      // implementation it is using once it has resolved one, and embedding is what resolves it.
      // Read in the other order it reports a prediction.
      this.repo.attachEmbedding(id, vector, this.embeddings.modelId);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Bring up to `limit` memories into the current gateway's vector space.
   *
   * This is how the vector column gets filled in practice. Existing rows predate the column;
   * rows written while no gateway was installed have none; rows embedded by a gateway that has
   * since been replaced have one that cannot be compared. All three are the same job, and all
   * three are found by `findNeedingEmbedding`.
   *
   * Bounded per call and idempotent, so it can run from a session start without making a session
   * start cost an unbounded number of model passes: repeated calls converge on full coverage.
   *
   * @param limit - Maximum memories to embed in this pass
   * @returns How many memories now have a current vector that did not before
   */
  async backfillEmbeddings(limit: number): Promise<number> {
    if (!this.embeddings) return 0;
    let done = 0;
    // One try around everything, including the repository reads and writes, because this method
    // is called as a fire-and-forget: nobody is holding the promise, so a rejection is an
    // unhandled rejection. The case is not hypothetical — a background pass outlives the process
    // that started it often enough that the test suite caught this one by closing its database
    // while a pass was in flight ("The database connection is not open").
    try {
      if (!(await this.embeddings.available())) return 0;
      const pending = this.repo.findNeedingEmbedding(this.embeddings.modelId, limit);
      if (pending.length === 0) return 0;

      const vectors = await this.embeddings.generateBatch(pending.map(m => m.content));
      const modelId = this.embeddings.modelId;
      for (const [i, memory] of pending.entries()) {
        const vector = vectors[i];
        if (!vector) continue;
        this.repo.attachEmbedding(memory.id, vector, modelId);
        done++;
      }
    } catch {
      // Whatever failed, the rows it did not reach are still pending, which is where they
      // started. The next pass retries them.
      return done;
    }
    return done;
  }

  /**
   * Search memories, ranked by how well each one answers the query.
   *
   * Two stages, and the split is load-bearing. The repository decides **eligibility** with a
   * SQL filter; this method decides **order** by scoring each candidate against the query
   * text. Before the split there was no second stage: candidates came back ordered by
   * `weight DESC` and truncated in SQL, so the query never influenced the result at all and a
   * memory matching one word of five outranked one matching all five whenever it weighed more.
   * Over a labelled corpus that was MRR 0.26 and recall@5 0.42; scoring the same candidate set
   * took it to 0.76 and 0.83 (`docs/evidence/recall-experiment.json`).
   *
   * The candidate request deliberately asks for far more rows than the caller wants, because
   * the SQL `LIMIT` is applied before anything has scored: truncating by weight first discards
   * the best match, and no ranker can recover it afterwards.
   *
   * Ranking is synchronous and needs no embedding gateway. A vector path exists and is measured
   * — see `experiments/recall` — and is deliberately not the default: it wins only on
   * morphological near-misses, loses on paraphrase, and gives a non-zero similarity to
   * unrelated text, which costs the false-positive property this path has for free (a query
   * sharing no word with any memory scores zero and returns nothing).
   *
   * @param query - Search parameters
   * @returns Matching memories, best first, truncated to `query.limit`
   */
  recall(query: RecallQuery): Memory[] {
    const limit = query.limit ?? DEFAULT_RECALL_LIMIT;
    const candidates = this.repo.recall({ ...query, limit: CANDIDATE_MULTIPLIER * limit });
    if (candidates.length === 0) return [];

    // An empty query means "no text filter" (session start, distill): there is nothing to score
    // against, so the repository's weight order is the right answer and the only one available.
    if (query.query.trim().length === 0) return candidates.slice(0, limit).map(r => r.memory);

    const byId = new Map(candidates.map(c => [c.memory.id, c.memory]));
    return this.hydrate(this.lexicalOrder(query.query, candidates.map(c => c.memory)), byId, limit);
  }

  /**
   * Recall, with a vector ranking fused into the lexical one.
   *
   * ## What it does, and what it deliberately does not
   *
   * It **reorders** the lexical candidate set; it never adds to it. The candidates still come
   * from the same SQL filter and the same lexical gate, so the property that makes this path
   * safe to trust survives: a query sharing no word with any memory still returns nothing. A
   * pure vector search does not have that property — it gives every pair of unrelated texts a
   * non-zero similarity and will always hand back its nearest neighbours, however far away they
   * are — and that is the measured reason the vector path is not the default (ADR-028 §2).
   *
   * The two rankings are combined by {@link reciprocalRankFusion}, which fuses **ranks** rather
   * than scores, because a lexical coverage score and a cosine are not on one scale and nothing
   * calibrates them.
   *
   * ## What this is NOT, and the figure it may not claim
   *
   * `experiments/recall` reports a `hybrid` configuration at MRR 0.80 / recall@5 0.79, and
   * `hybrid-model` at 0.86 / 0.88. **Those numbers do not belong to this method.** There the
   * vector arm ranks the eligible pool on its own and the fusion can therefore surface a memory
   * the word filter never proposed; here the vector arm only reorders what the word filter
   * already produced. The two differ exactly on the query class the vectors were wanted for:
   * asked "how do we keep what people type private" against a store whose matching memory says
   * "prompt history is a local staging buffer", this method returns **nothing** — measured
   * 2026-12-02 against the real store — because no candidate shares a content word and there is
   * nothing to reorder. Keyword recall returns nothing there too; this does not fix it.
   *
   * What it does buy is an order over the candidates that keyword coverage alone gets wrong, at
   * one query embed (~45ms warm, measured 56ms end to end through the MCP tool) and no corpus
   * cost, because every memory's vector was computed when it was written. Closing the paraphrase
   * gap needs the vector arm to search independently, which trades away the zero-match property
   * above and needs a decision recorded in ADR-028 §2 rather than a quiet change here.
   *
   * ## Why it can refuse
   *
   * It falls back to the lexical order, and says so, whenever the vector ranking would be built
   * on something less than the whole candidate set. A candidate with no current vector is absent
   * from the vector ranking, and an absent id gets no contribution from it under fusion — so
   * partial coverage does not degrade the ranking evenly, it penalises exactly the memories that
   * have not been embedded yet, which are the newest ones. Reporting `incomplete-coverage` and
   * returning the lexical order is the only answer that does not quietly depend on which rows a
   * background pass happened to reach.
   *
   * @param query - Search parameters
   * @returns The memories, best first, and which ranking produced that order
   */
  async recallHybrid(query: RecallQuery): Promise<HybridRecall> {
    const limit = query.limit ?? DEFAULT_RECALL_LIMIT;
    const candidates = this.repo.recall({ ...query, limit: CANDIDATE_MULTIPLIER * limit });
    return this.rank(candidates.map(c => c.memory), query.query, limit, true);
  }

  /**
   * Turn a candidate set into an order: lexical, optionally fused with a vector ranking.
   *
   * @param memories - The candidate set, already filtered by the repository
   * @param queryText - The raw query
   * @param limit - How many memories to return
   * @param semantic - Whether to attempt the vector ranking at all
   * @returns The memories, best first, and which ranking produced that order
   */
  private async rank(
    memories: readonly Memory[],
    queryText: string,
    limit: number,
    semantic: boolean,
  ): Promise<HybridRecall> {
    if (memories.length === 0) return { memories: [], method: 'lexical' };

    const byId = new Map(memories.map(m => [m.id, m]));
    const text = queryText.trim();

    // The repository's weight order is the only answer available with no query to rank against,
    // and it is also what plain recall returns in this case.
    if (text.length === 0) {
      return { memories: memories.slice(0, limit), method: 'lexical', reason: 'empty-query' };
    }

    const lexical = this.lexicalOrder(queryText, memories);
    const lexicalOnly = (reason?: LexicalFallbackReason): HybridRecall =>
      ({ memories: this.hydrate(lexical, byId, limit), method: 'lexical', reason });

    if (!semantic) return lexicalOnly();
    const gateway = this.embeddings;
    if (!gateway) return lexicalOnly('no-gateway');
    let vectorOrder: string[];
    try {
      if (!(await gateway.available())) return lexicalOnly('unavailable');

      // Collected rather than asserted: `every(m => m.embedding && ...)` proves the set is
      // covered but narrows nothing afterwards, so reading `m.embedding!` later would be the
      // compiler taking the claim on trust. Building the pairs while checking them means the
      // vector that gets compared is the one that was checked.
      const modelId = gateway.modelId;
      const vectors: Array<{ id: string; vector: Embedding }> = [];
      for (const m of memories) {
        if (!m.embedding || m.embeddingModel !== modelId) return lexicalOnly('incomplete-coverage');
        vectors.push({ id: m.id, vector: m.embedding });
      }

      // One embed for the whole call: the query. Every memory's vector was computed when it was
      // written, which is what makes this path affordable at all — the query side is ~45ms and
      // the corpus side is zero (docs/evidence/embedding-sequence-length.json).
      const queryVector = await gateway.generate(text);
      vectorOrder = rankByScore(
        vectors.map(v => ({ id: v.id, score: gateway.cosineSimilarity(queryVector, v.vector) })),
      );
    } catch {
      // A gateway that breaks mid-call costs the second opinion, never the recall.
      return lexicalOnly('unavailable');
    }

    const fused = reciprocalRankFusion([lexical, vectorOrder]);
    return { memories: this.hydrate(fused, byId, limit), method: 'hybrid' };
  }

  /**
   * Recall across the ordinary scopes — what is true of this repository, plus what is true of me
   * anywhere — as ONE ranked list.
   *
   * ## Why this is a service method and not two calls plus a merge
   *
   * Person-scoped memories are deliberately not pinned to a project (ADR-018 §1), so they cannot
   * be reached by the same predicate as project-scoped ones: two queries, each on an index. The
   * question is then how to merge two ranked lists, and the answer the MCP layer had was
   * `sort((a, b) => b.weight - a.weight)` — which **discards the ranking entirely** and restores
   * the weight order. That is the exact defect `recall`'s two-stage design exists to fix, still
   * in place one layer above it: the measurement that moved MRR from 0.26 to 0.76 was taken on
   * this service, and the tool above it re-sorted the result by weight before returning it.
   *
   * Ranking belongs here, so there is one place where candidate sets become an order. Both scopes
   * contribute candidates and the union is ranked **once**, which is also strictly better than
   * ranking twice and interleaving: a person memory that answers the query beats a project memory
   * that does not, which two separate rankings cannot express.
   *
   * @param input - Query, filters and scopes
   * @returns The memories, best first, and which ranking produced that order
   */
  async recallScoped(input: ScopedRecallInput): Promise<HybridRecall> {
    const limit = input.limit ?? DEFAULT_RECALL_LIMIT;
    const scopes: MemoryScope[] = input.scopes ?? ['project', 'person'];
    const shared = {
      query: input.query,
      category: input.category,
      memoryTypes: input.memoryTypes,
      tiers: input.tiers,
      limit: CANDIDATE_MULTIPLIER * limit,
    };

    const candidates: Memory[] = [];
    if (scopes.includes('project')) {
      candidates.push(
        ...this.repo.recall({ ...shared, project: input.project, scopes: ['project'] }).map(r => r.memory),
      );
    }
    for (const scope of scopes.filter(s => s !== 'project')) {
      // No project predicate: a person- or team-scoped memory is not about one repository, and
      // filtering it by this one would make it invisible from everywhere else.
      candidates.push(...this.repo.recall({ ...shared, scopes: [scope] }).map(r => r.memory));
    }

    // The same memory cannot arrive twice (one scope each), but de-duplicating by id costs
    // nothing and keeps the fusion arithmetic honest if that ever stops being true.
    const byId = new Map(candidates.map(m => [m.id, m]));
    return this.rank([...byId.values()], input.query, limit, input.semantic ?? false);
  }

  /**
   * Order memory ids by how well each answers `queryText`, best first.
   *
   * @param queryText - The raw query
   * @param memories - The candidate set, already filtered by the repository
   * @returns Ids, best first
   */
  private lexicalOrder(queryText: string, memories: readonly Memory[]): string[] {
    return rankByScore(
      memories.map(m => ({
        id: m.id,
        score: lexicalScore(queryText, {
          id: m.id,
          content: m.content,
          tags: m.tags,
          category: m.category,
          weight: m.weight,
        }),
      })),
    );
  }

  /**
   * Turn an ordered id list back into memories, dropping ids that are not in the map.
   *
   * @param ids - Ordered ids
   * @param byId - The candidate set
   * @param limit - How many to keep
   * @returns Memories in the given order
   */
  private hydrate(ids: readonly string[], byId: Map<string, Memory>, limit: number): Memory[] {
    return ids.slice(0, limit).flatMap(id => {
      const m = byId.get(id);
      return m ? [m] : [];
    });
  }

  /**
   * Delete a memory.
   *
   * @param id - Memory identifier
   * @param reason - Optional reason for deletion
   */
  forget(id: string, reason?: string): boolean {
    return this.repo.delete(id, reason ?? 'forgotten');
  }

  /**
   * Apply reinforcement boost to a memory.
   *
   * @param id - Memory identifier
   * @param boostType - Key from REINFORCEMENT_BOOSTS
   * @returns Reinforced memory
   */
  reinforce(id: string, boostType: keyof typeof REINFORCEMENT_BOOSTS): Memory {
    const memory = this.repo.findById(id);
    if (!memory) throw new Error(`Memory not found: ${id}`);
    const boosted = reinforceMemory(memory, REINFORCEMENT_BOOSTS[boostType]);
    this.repo.update(boosted);
    return boosted;
  }

  /**
   * Run a decay pass on all non-core memories not accessed within 7 days.
   *
   * @returns Number of memories processed
   */
  applyDecay(): number {
    const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    // Set-based, in the engine. A loop cost 10.4s at 50,000 memories and 1.08s even batched into one
    // transaction, against the 500ms NFR-04 budget; materialising tens of thousands of entities to
    // multiply one number is the wrong shape (docs/evidence/nfr-bench.json).
    //
    // `decayMemory` remains the single-memory path and the readable statement of the formula. A test
    // pins the two implementations to the same answer, because two copies of a formula is exactly the
    // kind of duplication that drifts.
    return this.repo.decayOlderThan(cutoff, this.clock.now());
  }

  /**
   * Evaluate and apply tier promotions based on access count.
   *
   * Buffer → Working at ≥3 accesses, Working → Core at ≥10.
   *
   * @returns Number of memories promoted
   */
  evaluateTierPromotions(): number {
    // Set-based, for the same reason as applyDecay. Order matters and is subtle: working -> core runs
    // FIRST, so a memory promoted out of buffer in this pass cannot skip straight through to core on
    // the same pass. Running buffer -> working first would let a row with 10+ accesses cross two
    // tiers at once, which no tier rule describes.
    const toCore = this.repo.promoteTier('working', 'core', 10);
    const toWorking = this.repo.promoteTier('buffer', 'working', 3);
    return toCore + toWorking;
  }
}
