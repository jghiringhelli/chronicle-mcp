/**
 * FastEmbedGateway — CPU embedding via the optional `fastembed` dependency.
 *
 * fastembed is an OPTIONAL dependency: it pulls native binaries (onnxruntime,
 * tokenizers) and downloads a model on first use. This gateway therefore:
 *   - dynamically imports fastembed so a missing/failed install does not break
 *     the process at load time;
 *   - lazily initialises the model once, on first embed;
 *   - throws EmbeddingError when unavailable, so callers fall back (e.g. the
 *     promote action degrades to lexical similarity).
 *
 * Model: BGE-small-en-v1.5 (384-dim), CPU execution provider. Weights are
 * cached under ~/.chronicle/models so the download happens once per machine.
 */

import os from 'node:os';
import path from 'node:path';
import type { EmbeddingGateway } from '../../ports/gateways/embedding-gateway.js';
import type { Embedding } from '../../domain/types.js';
import { EmbeddingError } from '../../shared/exceptions/index.js';

/**
 * Minimal shape of the fastembed model we depend on (kept loose — optional dep).
 *
 * `tokenizer` is NOT part of fastembed's published type surface. It is probed for at runtime
 * and every use is guarded, because reading it is what makes the sequence-length trim below
 * possible and we must degrade to the old behaviour rather than break if fastembed moves it.
 */
interface FlagEmbeddingModel {
  embed(texts: string[], batchSize?: number): AsyncGenerator<number[][], void, unknown>;
  queryEmbed(query: string): Promise<number[]>;
  tokenizer?: {
    setTruncation?(maxLength: number): void;
    setPadding?(options: { maxLength: number; padId: number; padToken: string }): void;
  };
}

const DEFAULT_BATCH_SIZE = 32;

/**
 * Sequence lengths the gateway will pad to, shortest first.
 *
 * ## Why this exists at all
 *
 * fastembed pads every text to a FIXED length — `setPadding({ maxLength })` at init, defaulting
 * to 512 (`fastembed/lib/cjs/fastembed.js`, `loadTokenizer`). It does not pad to the longest
 * text in the batch. So a seven-word query used to run a 512-token forward pass through
 * BGE-small: the model read five hundred tokens of `[PAD]` to answer a question twelve tokens
 * long. Measured on a 20-core Intel Ultra 7 255HX, model warm, 60 reps:
 *
 * | maxLength | p50 | p95 |
 * |---|---|---|
 * | 512 | 65.1ms | 108.4ms |
 * | 256 | 41.9ms | 51.2ms |
 * | 128 | 28.8ms | 49.9ms |
 * | 64 | 18.4ms | 41.3ms |
 *
 * The absolute numbers move by up to 2x between runs on a loaded machine; the ~3.5-4x ratio is
 * what reproduces. `docs/evidence/embedding-sequence-length.json`.
 *
 * ## Why it is free
 *
 * Padding is masked out of attention, so the output vector is IDENTICAL as long as nothing is
 * truncated — measured at cosine 1.000000 between the same text embedded at 512 and at 64.
 * That is the entire safety argument, and it is why `sequenceLengthFor` is conservative: the
 * moment a rung is too short the text is truncated and the vector silently changes (the same
 * text at 32, where truncation did bite, scored 0.951749).
 *
 * ## Why a ladder and not the exact length
 *
 * Each distinct tensor shape makes onnxruntime allocate its own arena. Four rungs bound that;
 * one shape per text length would not. Powers of two from 64, because below 64 nothing real
 * fits and above 512 the model cannot go (`max_position_embeddings: 512`).
 */
const MAX_SEQUENCE_LENGTH = 512;
const LENGTH_RUNGS = [64, 128, 256, MAX_SEQUENCE_LENGTH] as const;

/** BGE-small-en-v1.5's padding token, from the model's own `config.json` (`pad_token_id: 0`). */
const PAD_ID = 0;
const PAD_TOKEN = '[PAD]';

/**
 * fastembed's `queryEmbed` prepends this before tokenising (`fastembed.js`, `queryEmbed`).
 * Counted so the length bound covers what is actually tokenised, not what the caller passed.
 */
const QUERY_PREFIX = 'query: ';

/**
 * The shortest padding length that provably cannot truncate any of `texts`.
 *
 * ## The bound, and why it is safe rather than tuned
 *
 * WordPiece splits on whitespace first and then greedily cuts each word into subwords, so every
 * token it emits covers at least one NON-whitespace character of the input. The tokenised length
 * is therefore at most `non-whitespace characters + 2`, the two being `[CLS]` and `[SEP]`. That
 * is an upper bound and not an estimate: it holds for any input, including CJK, punctuation runs
 * and `[UNK]`, which is the property that lets this be an optimisation instead of a gamble.
 *
 * It is deliberately loose — English prose runs about four characters per token, so a 200-token
 * memory asks for a 512 rung it does not need. A tighter ratio would be faster and would be a
 * guess about the text, and a guess that is wrong truncates content with no error and no log.
 *
 * Capped at 512: beyond that fastembed truncates today, so this is never worse than the
 * behaviour it replaces.
 *
 * @param texts - The texts about to be embedded, exactly as they will be tokenised
 * @returns One of {@link LENGTH_RUNGS}
 */
export function sequenceLengthFor(texts: readonly string[]): number {
  let longest = 0;
  for (const text of texts) {
    let significant = 0;
    for (const char of text) if (!/\s/.test(char)) significant++;
    if (significant > longest) longest = significant;
  }
  const ceiling = longest + 2;
  return LENGTH_RUNGS.find((rung) => rung >= ceiling) ?? MAX_SEQUENCE_LENGTH;
}

export class FastEmbedGateway implements EmbeddingGateway {
  private modelPromise: Promise<FlagEmbeddingModel> | null = null;
  private unavailable = false;

  /**
   * Tail of the serialised embedding queue.
   *
   * Every embed runs through this, because trimming the sequence length mutates state shared by
   * the whole model: `setPadding` applies to the next `encode`, whichever call makes it.
   * `TeamPromotionService.buildSemanticIndex` already issues two `generateBatch` calls under one
   * `Promise.all`, so without this a short batch could set 64 while a long batch was mid-flight
   * and the long one would be truncated — wrong vectors, no error, no log, and a dedup decision
   * made on them. Serialising costs nothing the model was not already serialising: onnxruntime
   * runs one session.
   */
  private queue: Promise<unknown> = Promise.resolve();

  /** The length the tokenizer is currently configured for, to skip redundant reconfiguration. */
  private currentLength: number | null = null;

  /**
   * The vector space this gateway writes, for `EmbeddingGateway.modelId`.
   *
   * Carries the quantisation, not just the model: `model_optimized.onnx` is the Q build, and an
   * fp32 BGE-small would produce vectors close to these but not equal to them. "Close" is the
   * dangerous case — a mismatch nobody notices is worse than one that breaks loudly — so the
   * build is part of the identity.
   */
  readonly modelId = 'bge-small-en-v1.5-onnx-q';

  /**
   * De-duplication threshold for BGE-small's space: 0.75.
   *
   * Measured against the 51-memory pool (ADR-028): 7 of 11 labelled duplicates suppressed, none
   * of 12 novel memories lost. The previous service-wide constant of 0.83 was written for this
   * model and is also safe — it catches 6 — so this is a one-duplicate improvement, not a
   * correction. The constant was inert only because this gateway is absent from a default
   * install (ADR-017) and the service fell through to Jaccard.
   */
  readonly dedupThreshold = 0.75;

  /**
   * @param cacheDir - Where model weights are cached. Defaults to ~/.chronicle/models.
   */
  constructor(private readonly cacheDir = path.join(os.homedir(), '.chronicle', 'models')) {}

  /**
   * Whether embeddings can currently be produced (the model loads successfully).
   * Never throws — returns false when fastembed is missing or the model load fails.
   *
   * @returns True if a subsequent generate/generateBatch will work
   */
  async available(): Promise<boolean> {
    try {
      await this.model();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Generate an embedding for a single text.
   *
   * @param text - Text to embed
   * @returns 384-dim embedding
   * @throws {EmbeddingError} when fastembed is unavailable
   */
  async generate(text: string): Promise<Embedding> {
    const model = await this.model();
    return this.serialised(async () => {
      this.trimTo(model, sequenceLengthFor([QUERY_PREFIX + text]));
      return model.queryEmbed(text);
    });
  }

  /**
   * Generate embeddings for many texts in batched passes.
   *
   * @param texts - Texts to embed
   * @returns Embeddings in input order
   * @throws {EmbeddingError} when fastembed is unavailable
   */
  async generateBatch(texts: string[]): Promise<Embedding[]> {
    if (texts.length === 0) return [];
    const model = await this.model();
    return this.serialised(async () => {
      // One length for the whole call, taken from its longest text, because the padding is
      // configured on the tokenizer rather than per text: every chunk of this call is going to
      // one shape whatever we do, so the only choice is which, and the only safe which is the
      // one that fits the longest. Two calls MAY land on different rungs — that is harmless,
      // since a non-truncated vector is identical at every rung.
      this.trimTo(model, sequenceLengthFor(texts));
      const out: Embedding[] = [];
      for await (const batch of model.embed(texts, DEFAULT_BATCH_SIZE)) {
        for (const vector of batch) out.push(vector);
      }
      return out;
    });
  }

  /**
   * Cosine similarity between two equal-length embeddings.
   *
   * @param a - First embedding
   * @param b - Second embedding
   * @returns Similarity in [-1, 1]; 0 for empty or mismatched-length inputs
   */
  cosineSimilarity(a: Embedding, b: Embedding): number {
    if (a.length === 0 || a.length !== b.length) return 0;
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i++) {
      const x = a[i]!;
      const y = b[i]!;
      dot += x * y;
      normA += x * x;
      normB += y * y;
    }
    if (normA === 0 || normB === 0) return 0;
    return dot / (Math.sqrt(normA) * Math.sqrt(normB));
  }

  /**
   * Run `work` after every embed already queued, so that length changes cannot interleave.
   *
   * @param work - The embedding call, including its length reconfiguration
   * @returns Whatever `work` resolves to
   */
  private serialised<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    // The queue must survive a rejection, or one failed embed would poison every later one.
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /**
   * Point the tokenizer at `length`, if this build of fastembed lets us.
   *
   * Silent no-op when the tokenizer is not reachable or does not expose the setters: the result
   * is then fastembed's default 512 for everything, which is exactly the behaviour this method
   * optimises away. Slower, never wrong — the only acceptable failure mode for something that
   * reaches past a dependency's published surface.
   *
   * @param model - The loaded model
   * @param length - One of {@link LENGTH_RUNGS}
   */
  private trimTo(model: FlagEmbeddingModel, length: number): void {
    if (this.currentLength === length) return;
    const tokenizer = model.tokenizer;
    if (typeof tokenizer?.setTruncation !== 'function' || typeof tokenizer.setPadding !== 'function') {
      return;
    }
    tokenizer.setTruncation(length);
    tokenizer.setPadding({ maxLength: length, padId: PAD_ID, padToken: PAD_TOKEN });
    this.currentLength = length;
  }

  /** Lazily load (and memoize) the fastembed model. */
  private async model(): Promise<FlagEmbeddingModel> {
    if (this.unavailable) throw new EmbeddingError('fastembed is unavailable');
    if (!this.modelPromise) {
      this.modelPromise = this.load().catch((err: unknown) => {
        this.unavailable = true;
        this.modelPromise = null;
        throw new EmbeddingError(`Failed to initialise fastembed: ${String(err)}`);
      });
    }
    return this.modelPromise;
  }

  /** Dynamically import the optional dependency and initialise the model. */
  private async load(): Promise<FlagEmbeddingModel> {
    // Non-literal specifier keeps the bundler from hard-linking the optional dep.
    const mod = (await import('fastembed')) as unknown as {
      FlagEmbedding: { init(options: Record<string, unknown>): Promise<FlagEmbeddingModel> };
      EmbeddingModel: Record<string, string>;
      ExecutionProvider: Record<string, string>;
    };
    return mod.FlagEmbedding.init({
      model: mod.EmbeddingModel['BGESmallENV15'],
      executionProviders: [mod.ExecutionProvider['CPU']],
      cacheDir: this.cacheDir,
      showDownloadProgress: false,
    });
  }
}
