#!/usr/bin/env node
/**
 * SessionEnd -> chronicle `session end`.
 *
 * ## Why this exists
 *
 * `session end` is what applies memory decay and tier promotion: buffer memories age out,
 * reinforced ones are promoted, and the session is closed. Nothing was calling it. Measured on
 * this machine on 2026-12-01, the real store held three non-smoke-test sessions and **all three
 * had `ended_at` NULL** — opened and never closed, the decay pass never run since the store was
 * created. The tier model (ADR-012) was therefore a design, not a behaviour: everything stayed
 * exactly where it was first written.
 *
 * Decay is the half of a memory store that keeps it worth reading. Without it a buffer memory
 * from seven weeks ago ranks beside a decision made today, and the cure for that is not a better
 * ranker.
 *
 * ## Rules
 *
 *   SILENT, ALWAYS. The session is over; there is nobody to tell and no context to add. Output
 *   would only land in the transcript as noise.
 *
 *   NEVER FAILS. Every path exits 0.
 *
 *   BOUNDED. The decay pass is a single SQL statement and measured at 315ms median over 50,000
 *   memories (docs/evidence/nfr-bench.json), so the deadline here is generous rather than tight.
 *   Past it the child is killed and the session ends anyway.
 */
import { resolveServer, callTools, hookInput } from './chronicle-mcp-client.mjs';

const DEADLINE_MS = 10_000;

/** Exit without a word. Every path lands here, including the successful one. */
const quiet = () => process.exit(0);

async function main() {
  const server = resolveServer();
  if (!server) quiet();

  const input = await hookInput();
  const cwd = input.cwd || process.cwd();

  // No project argument: `session end` resolves the repository identity exactly as `start` does,
  // and closes that project's active session. Passing a different label here would open the
  // asymmetry the server-side handler was fixed for — a session nobody can close.
  await callTools(server, cwd, [{ name: 'session', arguments: { action: 'end' } }], DEADLINE_MS);

  quiet();
}

main().catch(quiet);
