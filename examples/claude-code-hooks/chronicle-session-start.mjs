#!/usr/bin/env node
/**
 * SessionStart -> chronicle `session start`, and `axon session_start` when licensed.
 *
 * ## What this is for, and why it changed
 *
 * It used to call `axon session_start` and nothing else. That call registers the session as a
 * contributor and claims queued work; it does not read memory. Measured on this machine on
 * 2026-12-01, after it had been firing for ten weeks: **127 contributor rows across 122
 * directories, and one single memory access in the entire store**. The only automatic thing
 * Chronicle did on a session start was write a row about the session. Nothing read the memory
 * the product exists to keep, so a new session still began with an empty slate — the exact
 * cold-start problem Chronicle was built for.
 *
 * So `session start` comes first now. It is local, needs no license, and returns the project's
 * core memories (confirmed, zero-decay entries), which is the read half of the loop.
 *
 * ## Three rules this script exists to enforce, none of which the MCP calls give for free
 *
 *   SILENT UNLESS IT HAS SOMETHING. No memories and no assignment prints nothing. A hook that
 *   announces itself on every session start is a hook that gets switched off within a week,
 *   taking the useful case with it.
 *
 *   NEVER FAILS A SESSION. Chronicle may be unbuilt, unlicensed, mid-migration or offline.
 *   Every failure path exits 0 with no output; starting a session must not depend on a memory
 *   tool being healthy.
 *
 *   BOUNDED, AND ONE PROCESS. A hard deadline caps what a session start can cost; past it the
 *   child is killed and the session proceeds. Both tool calls share one server process — see
 *   `chronicle-mcp-client.mjs` for why that matters.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveServer, callTools, hookInput } from './chronicle-mcp-client.mjs';

const DEADLINE_MS = 14_000;
const ROLE = 'builder';

/** How many recalled memories to put in front of the model. More is noise, not context. */
const MEMORY_LIMIT = 8;

/** Exit without a word. Every abnormal path lands here. */
const quiet = () => process.exit(0);

/** Whether a team license is configured. axon returns an error object without one. */
function licensed() {
  try {
    const home = process.env.CHRONICLE_HOME || join(homedir(), '.chronicle');
    const cfg = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
    return Boolean(cfg.teamToken && cfg.teamId);
  } catch {
    return false;
  }
}

/**
 * The memory block, or null when there is nothing to say.
 *
 * The standing instruction at the end is the write half of the loop, and it is worth more than
 * the recalled content above it. A memory store fills because something tells the model when to
 * write, with criteria specific enough to act on. Left to "remember what matters" it writes
 * nothing — which is what five memories in seven weeks looked like.
 *
 * @param session - The `session start` result
 * @returns Context text, or null
 */
function memoryBlock(session) {
  const memories = Array.isArray(session?.coreMemories) ? session.coreMemories.slice(0, MEMORY_LIMIT) : [];
  if (memories.length === 0) return null;

  return [
    `Chronicle recalled ${memories.length} memor${memories.length === 1 ? 'y' : 'ies'} for this project.`,
    'These are decisions and facts from earlier sessions. Treat them as established unless the',
    'code contradicts them, in which case say so rather than silently following either one.',
    '',
    ...memories.map((m) => `- [${m.memoryType}] ${String(m.content ?? '').replace(/\s+/g, ' ').trim()}`),
    '',
    'Before re-deriving something in this list, use it. To search further, call the chronicle',
    'tool with action "recall".',
    '',
    'Write one back — chronicle action "remember", confirmed=true — when this session settles a',
    'question whose answer a later session would otherwise have to work out again: a technology',
    'or pricing choice, a constraint discovered the hard way, a convention agreed with the user,',
    'a failure and what fixed it. Not progress reports, not what the code already says.',
  ].join('\n');
}

/**
 * The assignment block, or null when nothing was claimed.
 *
 * @param result - The `axon session_start` result
 * @returns Context text, or null
 */
function assignmentBlock(result) {
  if (!result || result.error || result.assigned !== true) return null;

  const wp = result.work_package ?? {};
  const where = result.same_repo
    ? 'in this repository'
    : `in another project: ${result.work_is_in_project} — switch to that repository before starting`;

  return [
    'Chronicle axon assigned this session a work package on startup.',
    '',
    `Title:    ${wp.title ?? '(untitled)'}`,
    `Detail:   ${wp.description ?? '(none)'}`,
    `Package:  ${wp.id ?? '(unknown)'}`,
    `Location: ${where}`,
    result.required_branch ? `Branch:   ${result.required_branch}` : null,
    '',
    'Tell the user what was picked up and confirm before starting work on it.',
    `Report completion with the chronicle axon tool: action "complete", id "${wp.id ?? ''}".`,
  ].filter((l) => l !== null).join('\n');
}

async function main() {
  const server = resolveServer();
  if (!server) quiet();

  const input = await hookInput();
  const cwd = input.cwd || process.cwd();

  // `session start` always; axon only when a license exists, because without one it returns an
  // error object on every single session start.
  const calls = [{ name: 'session', arguments: { action: 'start' } }];
  if (licensed()) {
    calls.push({ name: 'axon', arguments: { action: 'session_start', project_dir: cwd, role: ROLE } });
  }

  const results = await callTools(server, cwd, calls, DEADLINE_MS);
  if (!results) quiet();

  const memory = memoryBlock(results[0]);
  const assignment = assignmentBlock(results[1]);
  if (!memory && !assignment) quiet();

  const parts = [memory, assignment].filter(Boolean);
  const summary = assignment
    ? `Chronicle: claimed work — ${results[1]?.work_package?.title ?? 'a work package'}`
    : `Chronicle: ${results[0]?.coreMemories?.length ?? 0} memories recalled`;

  process.stdout.write(JSON.stringify({
    systemMessage: summary,
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: parts.join('\n\n') },
  }));
}

main().catch(quiet);
