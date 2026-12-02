#!/usr/bin/env node
/**
 * Is anything actually using this memory store?
 *
 * ## Why this instrument exists
 *
 * Every other number in `docs/evidence/` answers a question about quality: is the ranking good,
 * is de-duplication precise, is recall inside its budget. None of them answers whether a single
 * memory was ever written or read, and for two months none of them would have caught the answer:
 * the real store on this machine held **5 memories with 1 total read between them**, 10 of 16
 * tables empty, and a NULL vector on every row — while the recall ranker was being tuned against
 * a 51-memory fixture.
 *
 * MRR is the quality of an answer *given that someone asked*. This is the prior.
 *
 * ## What it reads, and what it deliberately does not
 *
 * Counts, lengths and timestamps. It does **not** read, print or aggregate the content of any
 * memory, prompt or insight: not one character of stored text reaches stdout. That is a hard
 * constraint rather than a courtesy — a memory store holds whatever the developer told it, and
 * the one thing an instrument must never do is make looking at your own metrics a disclosure.
 *
 * Read-only, no network, no credentials. Points at `CHRONICLE_HOME` (default `~/.chronicle`), so
 * it carries no machine-specific path.
 *
 * Usage:
 *   node scripts/store-usage.mjs            # print
 *   node scripts/store-usage.mjs --write    # also update docs/evidence/store-usage.json
 */

import { DatabaseSync } from 'node:sqlite';
import { writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, platform, arch } from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const OUT = join(ROOT, 'docs', 'evidence', 'store-usage.json');
const WRITE = process.argv.includes('--write');
const DB_PATH = join(process.env.CHRONICLE_HOME ?? join(homedir(), '.chronicle'), 'chronicle.db');

/** Tables whose row count alone says whether a feature has ever been used. */
const SURFACES = [
  'memories', 'sessions', 'insights', 'preferences', 'triggers', 'solutions',
  'prompt_log_buffer', 'contributors', 'work_packages', 'assignments', 'merge_requests',
];

function main() {
  if (!existsSync(DB_PATH)) {
    console.log(`No store at ${DB_PATH} — nothing to measure.`);
    console.log('That is the expected answer on a machine that has never run Chronicle.');
    return;
  }

  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const one = (sql, ...args) => db.prepare(sql).get(...args) ?? {};

  const present = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name),
  );

  const rows = {};
  for (const table of SURFACES) {
    rows[table] = present.has(table) ? one(`SELECT COUNT(*) AS n FROM "${table}"`).n : null;
  }

  // The headline pair. `reads` is the sum of access_count: every recall hit and every context
  // injection reinforces the memory it returned, so this is how often stored knowledge was
  // actually put in front of a model rather than merely kept.
  const m = one(`
    SELECT COUNT(*) AS stored,
           COALESCE(SUM(access_count), 0) AS reads,
           SUM(CASE WHEN access_count = 0 THEN 1 ELSE 0 END) AS never_read,
           SUM(CASE WHEN embedding IS NOT NULL THEN 1 ELSE 0 END) AS vectors,
           MIN(created_at) AS first_written,
           MAX(created_at) AS last_written
    FROM memories`);

  const vectorSpaces = present.has('memories')
    ? db.prepare(`SELECT embedding_model AS space, COUNT(*) AS n FROM memories
                  WHERE embedding IS NOT NULL GROUP BY embedding_model`).all()
    : [];

  const s = one(`
    SELECT COUNT(*) AS total,
           SUM(CASE WHEN ended_at IS NULL THEN 1 ELSE 0 END) AS never_closed,
           MAX(started_at) AS last_started
    FROM sessions`);

  // Lengths, not text: the fixture's memories are ~144 characters and the real ones ~940, which
  // is the difference that decides whether a measured sequence length is the right one.
  const lengths = present.has('memories')
    ? db.prepare('SELECT LENGTH(content) AS len FROM memories ORDER BY len').all().map((r) => r.len)
    : [];
  const pct = (p) => (lengths.length === 0 ? null : lengths[Math.min(lengths.length - 1, Math.floor(lengths.length * p))]);

  const report = {
    measurement: 'store usage — whether anything reads or writes this memory store',
    recordedAt: new Date().toISOString(),
    machine: `${platform()}-${arch()} / node ${process.versions.node}`,
    note: 'Counts, lengths and timestamps only. No memory, prompt or insight content is read.',
    memories: {
      stored: m.stored,
      reads: m.reads,
      neverRead: m.never_read,
      withVector: m.vectors,
      vectorSpaces,
      contentLengthChars: { p50: pct(0.5), p95: pct(0.95), max: lengths.at(-1) ?? null },
      firstWritten: m.first_written,
      lastWritten: m.last_written,
    },
    sessions: { total: s.total, neverClosed: s.never_closed, lastStarted: s.last_started },
    rowsPerSurface: rows,
    emptySurfaces: Object.entries(rows).filter(([, n]) => n === 0).map(([t]) => t),
  };

  db.close();

  console.log(`Store usage — ${report.machine}\n`);
  console.log(`memories stored      ${report.memories.stored}`);
  console.log(`  total reads        ${report.memories.reads}   (sum of access_count)`);
  console.log(`  never read         ${report.memories.neverRead}`);
  console.log(`  with a vector      ${report.memories.withVector}` +
    (vectorSpaces.length ? `   [${vectorSpaces.map((v) => `${v.space}: ${v.n}`).join(', ')}]` : ''));
  console.log(`  content chars      p50 ${report.memories.contentLengthChars.p50}  p95 ${report.memories.contentLengthChars.p95}`);
  console.log(`sessions             ${report.sessions.total}, ${report.sessions.neverClosed} never closed`);
  console.log(`\nrows per surface`);
  for (const [table, n] of Object.entries(rows)) {
    console.log(`  ${table.padEnd(20)} ${n === null ? '(absent)' : n}`);
  }
  console.log(`\nempty surfaces: ${report.emptySurfaces.length}/${SURFACES.length}` +
    (report.emptySurfaces.length ? ` — ${report.emptySurfaces.join(', ')}` : ''));
  console.log('\nA feature with an empty surface has never run here. That is a fact about use,');
  console.log('not about quality, and no other record in docs/evidence/ reports it.');

  if (WRITE) {
    writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`\nEvidence written to ${OUT.slice(ROOT.length + 1).replace(/\\/g, '/')}`);
  }
}

main();
