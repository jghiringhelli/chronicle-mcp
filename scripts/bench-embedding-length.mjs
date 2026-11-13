#!/usr/bin/env node
/**
 * Measure what padding length costs, and prove that shortening it is free.
 *
 * ## Why this exists
 *
 * fastembed pads every text to a FIXED sequence length — `setPadding({ maxLength })` at init,
 * default 512 — rather than to the longest text in the batch. A seven-word query therefore ran a
 * 512-token forward pass through BGE-small. `FastEmbedGateway.sequenceLengthFor` picks the
 * shortest rung that provably cannot truncate, and this script is the evidence for both halves
 * of that decision:
 *
 *   1. **the saving** — p50/p95 per rung, so the 3-4x is a measurement and not a claim;
 *   2. **that it is free** — cosine between the same text embedded at 512 and at each rung.
 *      Padding is masked out of attention, so a non-truncated vector is IDENTICAL at every
 *      rung. The moment a rung is too short the number falls away from 1.0, which is what makes
 *      this file a test rather than a brochure: the truncation row is expected to fail the
 *      identity and is reported, not hidden.
 *
 * A ratio is reported alongside the absolutes because the absolutes move by up to 2x between
 * runs on a loaded machine while the ratio reproduces. Every run records the machine, so a
 * number keeps its conditions.
 *
 * Safety: reads only the model cache under CHRONICLE_HOME (default ~/.chronicle/models). It
 * touches no database, writes no memory and uses no network once the model is cached.
 *
 * Requires the optional `fastembed` devDependency. Without it the script reports why it did not
 * run and exits 0, exactly as the experiment harness does — an absent optional dependency is a
 * normal state, not a failure.
 *
 * Usage:
 *   node scripts/bench-embedding-length.mjs            # measure and print
 *   node scripts/bench-embedding-length.mjs --write    # also update docs/evidence/
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, cpus, platform, arch } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const OUT = join(ROOT, 'docs', 'evidence', 'embedding-sequence-length.json');
const WRITE = process.argv.includes('--write');

const CACHE_DIR = join(process.env.CHRONICLE_HOME ?? join(homedir(), '.chronicle'), 'models');
const RUNGS = [512, 256, 128, 64, 32];
const REPS = 40;

/** A query of the length recall actually sees. */
const QUERY = 'how do we round money in invoices';
/**
 * A memory of the length memories actually are. The experiment fixture's memories are ~144
 * characters; the real store's are ~940 (p50, measured 2026-11-13), which is why the rung
 * ladder has to reach 512 and why trimming is a query-path win before it is a dedup one.
 */
const PASSAGE = 'Monetary amounts are stored as integer cents and rounded once on the invoice total, never per line item, because per-line rounding drifted by up to four cents on long invoices.';

const now = () => Number(process.hrtime.bigint()) / 1e6;
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))];
const round = (n) => Math.round(n * 100) / 100;

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

async function main() {
  const require = createRequire(join(ROOT, 'package.json'));
  let fe;
  try {
    fe = require('fastembed');
  } catch {
    console.log('fastembed is not installed — nothing measured.');
    console.log('It is an optional devDependency (ADR-017); install it to reproduce this file.');
    return;
  }

  const machine = `${platform()}-${arch()} / ${cpus().length} cores / node ${process.versions.node}`;
  console.log(`Embedding cost by padding length — ${machine}\n`);

  const rows = [];
  let reference = null;

  for (const maxLength of RUNGS) {
    const model = await fe.FlagEmbedding.init({
      model: fe.EmbeddingModel.BGESmallENV15,
      executionProviders: [fe.ExecutionProvider.CPU],
      cacheDir: CACHE_DIR,
      showDownloadProgress: false,
      maxLength,
    });

    await model.queryEmbed('warm up the session before timing it');
    const query = await model.queryEmbed(QUERY);
    const passage = (await model.embed([PASSAGE]).next()).value[0];

    const times = [];
    for (let i = 0; i < REPS; i++) {
      const t = now();
      // A fresh suffix each rep, so nothing can be served from a cache.
      await model.queryEmbed(`${QUERY} ${i}`);
      times.push(now() - t);
    }

    reference ??= { query, passage };
    rows.push({
      maxLength,
      p50: round(pct(times, 0.5)),
      p95: round(pct(times, 0.95)),
      max: round(Math.max(...times)),
      identicalToReference: {
        query: round(cosine(reference.query, query) * 1e6) / 1e6,
        passage: round(cosine(reference.passage, passage) * 1e6) / 1e6,
      },
    });
  }

  const slowest = rows[0];
  console.log('maxLength |   p50 |   p95 |   max | speedup | cos(query@512) | cos(passage@512)');
  for (const r of rows) {
    console.log(
      String(r.maxLength).padStart(9), '|',
      r.p50.toFixed(1).padStart(5), '|',
      r.p95.toFixed(1).padStart(5), '|',
      r.max.toFixed(1).padStart(5), '|',
      `${(slowest.p50 / r.p50).toFixed(2)}x`.padStart(7), '|',
      r.identicalToReference.query.toFixed(6).padStart(14), '|',
      r.identicalToReference.passage.toFixed(6).padStart(16),
    );
  }

  const truncating = rows.filter((r) => r.identicalToReference.passage < 0.999999);
  console.log(
    `\nRungs that changed the passage vector: ${truncating.map((r) => r.maxLength).join(', ') || 'none'}`,
  );
  console.log(
    'A rung is safe exactly while that column reads 1.000000. The ladder in FastEmbedGateway',
  );
  console.log('stops at 64 and never goes below it for that reason.');

  if (WRITE) {
    writeFileSync(OUT, `${JSON.stringify({
      measurement: 'embedding cost by padding length',
      recordedAt: new Date().toISOString(),
      machine,
      model: 'BGE-small-en-v1.5 (Qdrant onnx-Q), CPU execution provider',
      method: `${REPS} query embeds per rung, model warm, a fresh suffix per rep; the identity columns compare each rung's vector with the 512 one`,
      note: 'Absolutes move by up to 2x between runs on a loaded machine; the speedup column is what reproduces.',
      rungs: rows,
    }, null, 2)}\n`);
    console.log(`\nEvidence written to ${OUT.slice(ROOT.length + 1).replace(/\\/g, '/')}`);
  }
}

await main();
