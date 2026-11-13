/**
 * Unit tests for FastEmbedGateway.cosineSimilarity (pure math; no model load).
 */
import { describe, it, expect } from 'vitest';
import { FastEmbedGateway, sequenceLengthFor } from '../../../src/infrastructure/gateways/fastembed-gateway.js';

describe('FastEmbedGateway.cosineSimilarity', () => {
  const g = new FastEmbedGateway();

  it('scores identical vectors as 1', () => {
    expect(g.cosineSimilarity([1, 2, 3], [1, 2, 3])).toBeCloseTo(1);
  });

  it('scores orthogonal vectors as 0', () => {
    expect(g.cosineSimilarity([1, 0], [0, 1])).toBe(0);
  });

  it('scores opposite vectors as -1', () => {
    expect(g.cosineSimilarity([1, 1], [-1, -1])).toBeCloseTo(-1);
  });

  it('returns 0 for mismatched lengths', () => {
    expect(g.cosineSimilarity([1, 2, 3], [1, 2])).toBe(0);
  });

  it('returns 0 when either vector is empty or all-zero', () => {
    expect(g.cosineSimilarity([], [])).toBe(0);
    expect(g.cosineSimilarity([0, 0], [1, 1])).toBe(0);
  });
});

describe('sequenceLengthFor', () => {
  it('uses the shortest rung for a typical query', () => {
    expect(sequenceLengthFor(['how do we round money in invoices'])).toBe(64);
  });

  it('uses the shortest rung for no text at all', () => {
    expect(sequenceLengthFor([])).toBe(64);
    expect(sequenceLengthFor([''])).toBe(64);
  });

  it('climbs a rung rather than truncating', () => {
    // 'a ' repeated: 100 non-whitespace characters, so 100 tokens is the provable ceiling.
    expect(sequenceLengthFor(['a '.repeat(100)])).toBe(128);
    expect(sequenceLengthFor(['a '.repeat(200)])).toBe(256);
    expect(sequenceLengthFor(['a '.repeat(400)])).toBe(512);
  });

  it('caps at the model limit, so it is never worse than truncating at 512', () => {
    expect(sequenceLengthFor(['a '.repeat(5000)])).toBe(512);
  });

  it('takes the longest text in a batch, not the first or the last', () => {
    expect(sequenceLengthFor(['short', 'a '.repeat(200), 'short'])).toBe(256);
  });

  it('does not count whitespace, which no tokenizer emits', () => {
    // Same 60 characters of content; the spaced one must not climb a rung for its spaces.
    expect(sequenceLengthFor(['a'.repeat(60)])).toBe(sequenceLengthFor(['a '.repeat(60)]));
  });

  it('never returns a length outside the rung ladder', () => {
    for (const n of [0, 1, 61, 62, 63, 64, 65, 127, 200, 511, 513, 4096]) {
      expect([64, 128, 256, 512]).toContain(sequenceLengthFor(['x'.repeat(n)]));
    }
  });

  it('always leaves room for every token the text can produce', () => {
    // The invariant the whole optimisation rests on: a WordPiece tokenizer emits at most one
    // token per non-whitespace character, plus [CLS] and [SEP]. If this ever fails, the
    // gateway is silently truncating content.
    for (const n of [0, 1, 50, 61, 62, 100, 250, 253, 254, 300, 509, 510, 511]) {
      const text = 'x'.repeat(n);
      const ceiling = n + 2;
      expect(sequenceLengthFor([text])).toBeGreaterThanOrEqual(Math.min(512, ceiling));
    }
  });
});
