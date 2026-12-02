# Claude Code hooks — the loop that fills and reads the store

Registering Chronicle as an MCP server gives an assistant the *ability* to remember. It does not
make anything happen. These two hooks are what turn the ability into a loop, and they are here
because their absence is measurable rather than theoretical.

**What the absence looked like.** On the machine Chronicle was developed on, with the server
registered for ten weeks and a `SessionStart` hook already firing in every repository:

```
memories stored      5
  total reads        1      (sum of access_count, across all five)
  never read         4
  with a vector      0
sessions             3 real, 3 with ended_at NULL — decay had never run
empty surfaces       10 of 16 tables
```

Reproduce that line for your own store with `node scripts/store-usage.mjs` (counts only — it
never reads the content of a memory). The hook that was firing called `axon session_start`, which
registers the session as a contributor and does not touch memory: it had written 127 contributor
rows and caused zero recalls.

## What each hook does

**`chronicle-session-start.mjs`** — the read half, and the write trigger.

- Calls `session start`, which returns the project's core memories, and puts them in front of the
  model as `additionalContext`. This is the thing that was missing: without it a new session
  begins with an empty slate, which is the problem Chronicle exists to solve.
- Ends that context with a standing instruction about *when* to call `remember`, with criteria
  specific enough to act on. This matters more than it looks. A memory store fills because
  something tells the model when to write; "remember what matters" produces nothing.
- Calls `axon session_start` as well, but only when a team license is configured — without one it
  returns an error object on every single session start.
- Prints nothing when there are no memories and no assignment.

**`chronicle-session-end.mjs`** — the housekeeping half.

- Calls `session end`, which applies memory decay and tier promotion (ADR-012) and closes the
  session. Nothing else calls it, and a store whose sessions never close is a store where nothing
  ever decays: a buffer memory from seven weeks ago ranks beside a decision made today, and the
  cure for that is not a better ranker.
- Always silent. The session is over; there is nobody to tell.

**`chronicle-mcp-client.mjs`** — a forty-line MCP stdio client the other two share. Hand-rolled so
the hooks have no dependency on Chronicle's `node_modules`: the hooks are machine-global and the
repository may be absent or mid-install.

## Three properties, deliberate in all three files

- **Silent unless it has something.** A hook that announces itself on every session start is a
  hook that gets switched off within a week, taking the useful case with it.
- **Never fails a session.** Every abnormal path exits 0 with no output. Chronicle may be unbuilt,
  unlicensed, mid-migration or offline; starting a session must not depend on a memory tool being
  healthy.
- **Bounded.** A hard deadline caps what a session boundary can cost, and both tool calls share
  **one** server process — spawning Node with the MCP SDK costs ~265ms before any Chronicle code
  runs (`docs/evidence/nfr-bench.json`), so a second spawn would double the cost for nothing.

## Install

1. Copy the three `.mjs` files into `~/.claude/hooks/`.

2. Tell them where the server is, by whichever of these suits you — they are tried in this order:

   - `CHRONICLE_SERVER=/path/to/dist/cli.js` in the environment;
   - a single line in `~/.chronicle/server-path` holding that path (how to point them at a local
     checkout without editing shared code);
   - nothing at all, if `chronicle-mcp` is installed where Node can resolve it from your home
     directory.

   If none resolves, the hooks exit quietly. A machine with no Chronicle is a normal machine.

3. Add both to `~/.claude/settings.json`, merging with whatever hooks are already there:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node",
            "args": ["<your home>/.claude/hooks/chronicle-session-start.mjs"],
            "timeout": 15,
            "statusMessage": "Recalling what we know"
          }
        ]
      }
    ],
    "SessionEnd": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node",
            "args": ["<your home>/.claude/hooks/chronicle-session-end.mjs"],
            "timeout": 12,
            "statusMessage": "Closing the Chronicle session"
          }
        ]
      }
    ]
  }
}
```

4. Check it did something, which is the only step that produces evidence:

```
node scripts/store-usage.mjs
```

`total reads` should move after a session or two. If it does not, the loop is not closed on your
machine, whatever the configuration says.

## What this does not do

It does not make memory writing automatic. No hook can judge whether something is worth
remembering — only the model, mid-task, can — so the write side is an instruction, not a
mechanism, and an instruction can be ignored. The honest measure of whether it works is the
`reads` and `stored` counts a week later, not the presence of the hook.
