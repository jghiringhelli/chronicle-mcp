/**
 * A minimal MCP stdio client, shared by the Chronicle session hooks.
 *
 * Hand-rolled rather than via the SDK so these hooks have no dependency on chronicle's
 * node_modules being installed: the hooks are global and the repository may not be present or
 * may be mid-install. The protocol surface a hook needs is initialize plus tools/call, which is
 * about forty lines — less than the failure mode it avoids.
 *
 * Every call in a sequence goes through ONE server process. Spawning Node with the MCP SDK costs
 * ~265ms before any Chronicle code runs (chronicle's own NFR-02 measurement), so a second spawn
 * would double the cost of a hook for nothing.
 */
import { spawn } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

/**
 * Where the built server lives, resolved rather than hard-coded.
 *
 * Three sources, in order, because a hook is machine-global while a Chronicle install is not:
 *
 *   1. `CHRONICLE_SERVER` — an explicit path, which is what CI and a container will set.
 *   2. `~/.chronicle/server-path` — one line holding a path. This is how a developer running from
 *      a checkout points the hooks at it without editing them, which matters because the hooks
 *      are shared code and the path is not.
 *   3. the installed package, resolved from the home directory.
 *
 * Returns null when none resolves, and every hook treats that as "exit quietly": a machine with
 * no Chronicle is a normal machine, not a broken one.
 *
 * @returns An absolute path to the server entry point, or null
 */
export function resolveServer() {
  const fromEnv = process.env.CHRONICLE_SERVER;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;

  const pointer = join(process.env.CHRONICLE_HOME ?? join(homedir(), '.chronicle'), 'server-path');
  if (existsSync(pointer)) {
    try {
      const path = readFileSync(pointer, 'utf8').trim();
      if (path && existsSync(path)) return path;
    } catch { /* unreadable pointer is the same as no pointer */ }
  }

  try {
    return createRequire(join(homedir(), 'package.json')).resolve('chronicle-mcp/dist/cli.js');
  } catch {
    return null;
  }
}

/**
 * Drive the server and make every call in `calls`, in order.
 *
 * Never rejects and never throws: a hook must not be able to fail a session, so every
 * abnormal path resolves. A deadline hit part-way through keeps whatever already came back.
 *
 * @param server - Path to the server entry point, from {@link resolveServer}
 * @param cwd - Working directory the server resolves the project identity from
 * @param calls - `{ name, arguments }` tool calls, in order
 * @param deadlineMs - Hard cap on the whole sequence
 * @returns One parsed result per call — `null` for a call that failed — or null if nothing came back
 */
export function callTools(server, cwd, calls, deadlineMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [server], {
        cwd,
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      resolve(null);
      return;
    }

    const results = [];
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* already gone */ }
      resolve(value);
    };
    const timer = setTimeout(() => finish(results.length > 0 ? results : null), deadlineMs);
    child.on('error', () => finish(null));
    child.on('exit', () => finish(results.length > 0 ? results : null));

    const send = (msg) => { try { child.stdin.write(`${JSON.stringify(msg)}\n`); } catch { finish(null); } };
    // Ids 2..n+1 are the calls, so `msg.id - 2` indexes `calls`.
    const sendCall = (i) => send({ jsonrpc: '2.0', id: i + 2, method: 'tools/call', params: calls[i] });

    let buffer = '';
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }

        if (msg.id === 1) {
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          sendCall(0);
          continue;
        }
        const index = msg.id - 2;
        if (index < 0 || index >= calls.length) continue;
        const text = (msg.result?.content ?? []).map((c) => c.text ?? '').join('');
        try { results[index] = JSON.parse(text); } catch { results[index] = null; }
        if (index + 1 < calls.length) sendCall(index + 1);
        else finish(results);
      }
    });

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'claude-code-chronicle-hook', version: '2.0.0' },
      },
    });
  });
}

/**
 * Read a hook's stdin payload. An unreadable one is not a reason to fail.
 *
 * @returns The parsed payload, or `{}`
 */
export async function hookInput() {
  try {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    return {};
  }
}
