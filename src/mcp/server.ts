/**
 * Chronicle MCP server — wires services and registers all tools.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { getDatabase } from '../infrastructure/db/database.js';
import { getConfig } from '../shared/config/index.js';
import {
  SqliteMemoryRepository,
  SqliteSessionRepository,
  SqlitePreferenceRepository,
  SqliteTeamRepository,
} from '../adapters/repositories/index.js';
import { MemoryService } from '../services/memory-service.js';
import { SessionService } from '../services/session-service.js';
import { TriggerService } from '../services/trigger-service.js';
import { PreferenceService } from '../services/preference-service.js';
import { CoordinationService } from '../services/coordination-service.js';
import type { ContributorRole } from '../services/coordination-service.js';
import { syncCoordination, syncMemories, syncInsights, pushSessionSummary } from '../services/sync.js';
import { TeamService } from '../services/team-service.js';
import { PromptLogService } from '../services/prompt-log-service.js';
import { buildDistillPrompt, applyDistillResult, getExistingInsights } from '../services/distill.js';
import { TeamSyncService } from '../services/team-sync-service.js';
import { PatternService } from '../services/pattern-service.js';
import { TeamPromotionService } from '../services/team-promotion-service.js';
import { FastEmbedGateway } from '../infrastructure/gateways/fastembed-gateway.js';
import { LexicalVectorGateway } from '../infrastructure/gateways/lexical-vector-gateway.js';
import { FirstAvailableEmbeddingGateway } from '../infrastructure/gateways/first-available-embedding-gateway.js';
import { registerTeamTools } from './team-tools.js';
import { validateTeamToken } from './team-gate.js';
import { NodeIdGenerator } from '../infrastructure/gateways/node-id-generator.js';
import { NodeClock } from '../infrastructure/gateways/node-clock.js';
import type { MemoryType, MemoryScope } from '../domain/types.js';
import { resolveProject, resolveProjectIdentity } from '../shared/repo-identity.js';
import { REINFORCEMENT_BOOSTS } from '../domain/types.js';

/** Wire up all services and register MCP tools. */
/**
 * How many memories one session start may bring into the current vector space.
 *
 * Bounded because the work is a model pass per memory — ~45ms each warm, plus the model load on
 * the first one — and a session start that embeds an unbounded store would be a session start
 * that hangs on a cold machine. Twenty converges a store of a few hundred within a handful of
 * sessions and costs about a second in the background of one of them.
 */
const SESSION_START_BACKFILL = 20;

export function createMcpServer(): McpServer {
  const db = getDatabase();
  const idGen = new NodeIdGenerator();
  const clock = new NodeClock();
  const memRepo = new SqliteMemoryRepository(db);
  const sessRepo = new SqliteSessionRepository(db);
  const prefRepo = new SqlitePreferenceRepository(db);
  // fastembed when the user installed it (ADR-017 kept that upgrade open), the dependency-free
  // vectors otherwise. Constructed before the services that take it, because two of them do.
  const embeddings = new FirstAvailableEmbeddingGateway([new FastEmbedGateway(), new LexicalVectorGateway()]);
  const memSvc = new MemoryService(memRepo, idGen, clock, embeddings);
  const sessSvc = new SessionService(sessRepo, idGen, clock);
  const trigSvc = new TriggerService(db);
  const prefSvc = new PreferenceService(prefRepo, idGen);
  const coordSvc = new CoordinationService(db);
  const teamRepo = new SqliteTeamRepository(db);
  const teamSvc = new TeamService();
  const promptLogSvc = new PromptLogService(teamRepo, idGen);
  const teamSyncSvc = new TeamSyncService(teamRepo, promptLogSvc);
  const patternSvc = new PatternService(teamRepo);
  // Handing the promotion service a FastEmbedGateway alone meant every default install fell
  // back to lexical similarity, which measured precision 0.00 and merged two contradictory
  // memories (docs/evidence/dedup-experiment.json).
  const promotionSvc = new TeamPromotionService(db, teamRepo, teamSyncSvc, embeddings);

  const server = new McpServer({ name: 'chronicle', version: '0.4.0' });

  // ── chronicle ─────────────────────────────────────────────────────────────
  // Covers: memory CRUD, triggers, preferences, stats, decay.

  server.tool(
    'chronicle',
    [
      'Persistent memory across Claude Code sessions.',
      '',
      'RECALL at the start of any substantive block — a new domain conversation, a decision point, returning to a topic from a prior session. Recall is cheap (~1s) and the value is high: prior context informs current work instead of being re-derived. Skipping recall means losing inherited context.',
      '',
      'REMEMBER after any architectural decision — technology choices, pricing decisions, customer-facing positioning, infrastructure setup, methodology pivots, anything you would want the NEXT session to inherit without re-deriving. The cost is ~1s; the value compounds across every future session that touches the same domain.',
      '',
      'Six memory types: episodic (it happened), semantic (it is true), procedural (how-to), architectural (why), insight (pattern), coordination (team-state). Set confirmed=true for decisions that should never decay (Core tier).',
      '',
      'Tag with project + descriptive keywords so future recall finds the memory. Use stats periodically to confirm the system is healthy; use decay sparingly (it runs automatically on session end).',
    ].join('\n'),
    {
      action: z.enum([
        'remember', 'recall', 'forget',
        'trigger', 'check',
        'pref', 'prefs',
        'stats', 'decay',
      ]).describe(
        'remember=store-decision | recall=load-prior-context | forget=delete | ' +
        'trigger=set-guard | check=fire-triggers | ' +
        'pref=set-preference | prefs=get-preferences | ' +
        'stats=summary | decay=run-decay',
      ),
      // Shared
      id:           z.string().optional().describe('Memory or trigger ID'),
      project:      z.string().optional()
                      .describe('Leave UNSET — it is derived from the repository you are in (e.g. github.com/owner/repo). Only pass it to address a different project on purpose.'),
      scope:        z.enum(['project', 'person', 'team']).optional()
                      .describe('project=true of this repo (default) | person=true of me anywhere, syncs across my machines | team=shared with the team. Crossing to another person is always deliberate: use the team tool to share.'),
      category:     z.string().optional(),
      // remember
      content:      z.string().optional(),
      memory_type:  z.enum(['episodic', 'semantic', 'procedural', 'architectural', 'insight', 'coordination']).optional()
                      .describe('episodic=happened | semantic=is-true | procedural=how-to | architectural=why | insight=pattern | coordination=team-state'),
      tags:         z.array(z.string()).optional(),
      confirmed:    z.boolean().optional().describe('Permanent truth — zero decay, Core tier'),
      // recall / prefs
      query:        z.string().optional(),
      memory_types: z.array(z.enum(['episodic', 'semantic', 'procedural', 'architectural', 'insight', 'coordination'])).optional(),
      tiers:        z.array(z.enum(['buffer', 'working', 'core'])).optional(),
      limit:        z.number().optional(),
      context:      z.string().optional(),
      // trigger
      trigger_action: z.string().optional().describe('Action keyword for trigger/check ops (e.g. "deploy")'),
      severity:       z.enum(['critical', 'warning', 'info']).optional(),
      // pref
      pref_key:   z.string().optional(),
      pref_value: z.string().optional(),
      strength:   z.enum(['strong', 'moderate', 'weak']).optional(),
      semantic:   z.boolean().optional()
                    .describe('recall: re-order the keyword hits by meaning as well as by words. It REORDERS and never widens — a query sharing no word with any memory still returns nothing, so this does not find paraphrases. Needs embeddings; without them the keyword order is returned and the response says why.'),
    },
    async (args) => {
      switch (args.action) {

        case 'remember': {
          // Project identity is DERIVED from the repository, not taken from whatever label the
          // agent guessed this session (ADR-018 §2). An explicit argument still wins.
          const identity = resolveProject(args.project);
          const scope = (args.scope ?? 'project') as MemoryScope;
          const memory = memSvc.remember({
            content: args.content ?? '',
            memoryType: (args.memory_type ?? 'semantic') as MemoryType,
            // A person-scoped memory is about the developer, not the repo, so it is not pinned to
            // one: pinning it would make it invisible from every other project.
            project: scope === 'person' ? undefined : identity.id,
            scope,
            category: args.category,
            tags: args.tags,
            confirmed: args.confirmed,
          });
          // Vectorise AFTER answering, never before. The write is already durable, so the only
          // thing an embed can cost here is the agent's patience — and a `remember` that waits
          // ~45ms on a model is one an agent learns to skip. A failure leaves the row pending for
          // the next backfill; `embed` reports rather than throws, so nothing here can reject.
          void memSvc.embed(memory.id, memory.content);
          return { content: [{ type: 'text', text: JSON.stringify({
            id: memory.id, tier: memory.tier, weight: memory.weight,
            scope: memory.scope, project: memory.project,
            // Tell the caller how the project was established: anything but `remote` is a fallback
            // that may not join across machines (ADR-018 §2).
            projectSource: identity.source,
          }) }] };
        }

        case 'recall': {
          // Default recall is "what is true about this repository, plus what is true about me".
          // Both scopes and the merge live in the service, because the merge IS a ranking
          // decision: this handler used to union the two scopes and re-sort by weight, which
          // threw away the relevance order the ranker had just computed.
          const identity = resolveProject(args.project);
          const result = await memSvc.recallScoped({
            query: args.query ?? '',
            project: identity.id,
            category: args.category,
            memoryTypes: args.memory_types as MemoryType[] | undefined,
            tiers: args.tiers,
            scopes: args.scope ? [args.scope as MemoryScope] : undefined,
            limit: args.limit ?? 20,
            semantic: args.semantic,
          });
          for (const m of result.memories) {
            try { memSvc.reinforce(m.id, 'RECALL_HIT'); } catch { /* non-fatal */ }
          }
          return {
            content: [{ type: 'text', text: JSON.stringify({
              method: result.method,
              // Present only when meaning-ranking was asked for and not delivered. A caller that
              // believes it got the vector ranking would attribute the order to the ranking
              // instead of to its absence.
              ...(result.reason ? { lexicalBecause: result.reason } : {}),
              memories: result.memories.map(m => ({
                id: m.id, content: m.content, memoryType: m.memoryType,
                tier: m.tier, weight: m.weight, project: m.project, scope: m.scope,
                category: m.category, tags: m.tags,
              })),
            }) }],
          };
        }

        case 'forget': {
          const deleted = memSvc.forget(args.id ?? '', args.context);
          return { content: [{ type: 'text', text: JSON.stringify(
            deleted
              ? { deleted: true, message: 'Deleted.' }
              : { deleted: false, message: `No memory with id "${args.id ?? ''}" — nothing was deleted.` },
          ) }] };
        }

        case 'trigger': {
          const id = trigSvc.setTrigger({
            action: args.trigger_action ?? '',
            content: args.content ?? '',
            severity: args.severity,
            memoryId: args.id,
          });
          return { content: [{ type: 'text', text: JSON.stringify({ id, message: 'Trigger set.' }) }] };
        }

        case 'check': {
          const triggers = trigSvc.checkTriggers(args.trigger_action ?? '', args.project);
          for (const t of triggers) {
            if (t.memoryId) {
              try { memSvc.reinforce(t.memoryId, 'TRIGGER_HIT'); } catch { /* non-fatal */ }
            }
          }
          return { content: [{ type: 'text', text: JSON.stringify(triggers) }] };
        }

        case 'pref': {
          prefSvc.setPreference(args.pref_key ?? '', args.pref_value ?? '', args.context, args.strength, args.project);
          return { content: [{ type: 'text', text: JSON.stringify({ message: 'Preference set.' }) }] };
        }

        case 'prefs': {
          const prefs = args.context
            ? prefSvc.getRelevantPreferences(args.context, args.project)
            : prefSvc.getPreferences(args.project);
          return {
            content: [{ type: 'text', text: JSON.stringify(prefs.map(p => ({
              key: p.key, value: p.value, context: p.context, strength: p.strength, project: p.project,
            }))) }],
          };
        }

        case 'stats': {
          const total   = memRepo.count(args.project ? { project: args.project } : undefined);
          const buffer  = memRepo.count({ tier: 'buffer',  ...(args.project ? { project: args.project } : {}) });
          const working = memRepo.count({ tier: 'working', ...(args.project ? { project: args.project } : {}) });
          const core    = memRepo.count({ tier: 'core',    ...(args.project ? { project: args.project } : {}) });
          return {
            content: [{ type: 'text', text: JSON.stringify({ total, byTier: { buffer, working, core }, project: args.project, boosts: REINFORCEMENT_BOOSTS }) }],
          };
        }

        case 'decay': {
          const decayed  = memSvc.applyDecay();
          const promoted = memSvc.evaluateTierPromotions();
          return { content: [{ type: 'text', text: JSON.stringify({ memoriesDecayed: decayed, memoriesPromoted: promoted }) }] };
        }

        default:
          return { content: [{ type: 'text', text: JSON.stringify({ error: `Unknown action: ${args.action}` }) }] };
      }
    },
  );

  // ── session ───────────────────────────────────────────────────────────────
  // Covers: start, end, recover.

  server.tool(
    'session',
    [
      'Manage Chronicle session boundaries.',
      '',
      'Call session START at the beginning of substantive multi-turn work — this automatically injects the project\'s core memories (confirmed=true entries) into context, so the session begins with prior knowledge instead of an empty slate.',
      '',
      'Call session END at session close — applies memory decay + tier promotions, keeps the memory store from sprawling, and persists any session summary you pass.',
      '',
      'Call session RECOVER to resume an active session by ID or project name — useful when work was interrupted.',
    ].join('\n'),
    {
      action:  z.enum(['start', 'end', 'recover', 'distill']).describe('start=load-core-memories | end=decay-and-promote | recover=resume-interrupted-session | distill=synthesize-profile/lessons/playbook(two-phase)'),
      project: z.string().optional(),
      device:  z.string().optional(),
      id:      z.string().optional(),
      summary: z.string().optional(),
      result:  z.string().optional()
        .describe('distill phase 2: the JSON object you synthesized from the prompt phase 1 returned ({profile, lesson, playbook, bias}). Omit it to get the prompt.'),
      prompt_log_ids: z.array(z.string()).optional()
        .describe('distill phase 2: the ids phase 1 returned, so exactly those rows are marked analysed'),
    },
    async (args) => {
      switch (args.action) {

        case 'start': {
          // Multi-machine is on whenever a remote is configured — no second flag (ADR-018 §3).
          // Pull first so the session begins with what another machine learned. Fire-and-forget:
          // a session must start even with no network, and `skipped: true` is the normal answer for
          // the single-machine case (ADR-010 §3).
          const cfgStart = getConfig();
          if (cfgStart.railwayUrl) {
            void syncMemories().catch(() => { /* offline — local store is the source of truth */ });
            void syncInsights().catch(() => { /* offline — non-fatal */ });
          }
          const startProject = args.project ?? resolveProject().id;
          const sess = sessSvc.startSession(startProject, args.device);
          // The project has to be the resolved identity, not the raw argument. Unset — which is
          // what a SessionStart hook passes — the project predicate disappeared and this returned
          // core memories from EVERY repository on the machine, so the one call whose whole job is
          // "what do I already know about where I am" answered with everywhere.
          const coreResult = await memSvc.recallScoped({
            query: '', project: startProject, tiers: ['core'], limit: 10,
          });
          const coreMemories = coreResult.memories;
          for (const m of coreMemories) {
            try { memSvc.reinforce(m.id, 'CONTEXT_INJECT'); } catch { /* non-fatal */ }
          }
          // Bring a slice of the store into the current vector space, off the critical path.
          // This is how the embedding column gets filled: rows that predate it, rows written
          // while no gateway was installed, and rows left behind by a gateway that has since been
          // replaced are all the same job. Bounded per session so it converges over several
          // sessions instead of making one of them slow, and fire-and-forget because a session
          // must start whether or not a model is present (ADR-017).
          void memSvc.backfillEmbeddings(SESSION_START_BACKFILL);
          return {
            content: [{ type: 'text', text: JSON.stringify({
              id: sess.id, project: sess.project, status: sess.status, startedAt: sess.startedAt,
              coreMemories: coreMemories.map(m => ({ id: m.id, content: m.content, memoryType: m.memoryType })),
            }) }],
          };
        }

        case 'end': {
          // Resolve the same way `recover` does: an id if given, otherwise the project's active
          // session. Without this fallback the documented F7 flow is impossible — an agent that
          // called `start` with a project and did not retain the returned id could never end it,
          // and got `Session not found: ` with an empty id. Found by scripts/smoke-mcp.mjs.
          // Resolve the project the same way `start` does, or the symmetry breaks: `start` with no
          // argument opens a session on the derived repository identity, so `end` with no argument
          // must close that one rather than demand an id the caller never saw (ADR-018 §2).
          const endProject = args.project ?? resolveProject().id;
          const sessionId = args.id ?? sessSvc.getActiveSession(endProject)?.id;
          if (!sessionId) {
            return { content: [{ type: 'text', text: JSON.stringify({
              error: `No active session for project "${endProject}". Pass an id, or call session start first.`,
              project: endProject,
            }) }] };
          }
          const sess     = sessSvc.endSession(sessionId, args.summary);
          const decayed  = memSvc.applyDecay();
          const promoted = memSvc.evaluateTierPromotions();

          // Push AFTER decay and promotion, so the other machines receive settled weights and tiers
          // rather than a mid-maintenance snapshot. Awaited, unlike the pull at session start: this
          // is the last thing the session does, and losing the push would lose the session's work.
          let mirrored: { pushed: number; pulled: number; skipped: boolean } | undefined;
          const cfgEnd = getConfig();
          if (cfgEnd.railwayUrl) {
            try {
              const [mem] = await Promise.all([
                syncMemories(),
                syncInsights().catch(() => undefined),
                pushSessionSummary(sess).catch(() => undefined),
              ]);
              mirrored = { pushed: mem.pushed, pulled: mem.pulled, skipped: mem.skipped };
            } catch { /* offline — the local store keeps everything; the next boundary retries */ }
          }
          // Opportunistic team-knowledge sync at session close (non-fatal, offline-safe).
          const cfg = getConfig();
          if (cfg.teamToken && cfg.teamId) teamSyncSvc.sync().catch(() => { /* offline — non-fatal */ });
          return {
            content: [{ type: 'text', text: JSON.stringify({
              id: sess.id, status: sess.status, endedAt: sess.endedAt,
              maintenance: { memoriesDecayed: decayed, memoriesPromoted: promoted },
              // Absent when no remote is configured, which is the ordinary single-machine case.
              ...(mirrored ? { mirror: mirrored } : {}),
            }) }],
          };
        }

        // EDR-005 / ADR-026 — the chronicle's middle step: aggregate the session's memories and the
        // staged prompt history into profile, lessons and playbook. Two phases because this server
        // has no sampling channel: the calling agent is the model, so its own turn is the round-trip.
        case 'distill': {
          const distillProject = args.project ?? resolveProject().id;

          // Phase 2: apply what the agent synthesized, then move the lifecycle on.
          if (args.result !== undefined) {
            let updates: Record<string, string>;
            try {
              updates = JSON.parse(args.result) as Record<string, string>;
            } catch (err) {
              return { content: [{ type: 'text', text: JSON.stringify({
                error: `result is not JSON: ${err instanceof Error ? err.message : String(err)}`,
                hint: 'Pass the object phase 1 asked for: {"profile": "...", "lesson": "...", "playbook": "..."}',
              }) }] };
            }
            applyDistillResult(updates, distillProject);
            // Exactly the ids phase 1 covered, never "everything unanalysed now" — a row staged
            // during the agent's turn has not been read and must not be marked as if it had.
            const analysed = args.prompt_log_ids ?? [];
            if (analysed.length > 0) promptLogSvc.markAnalysed(analysed);
            const evicted = promptLogSvc.evictAnalysed();
            return { content: [{ type: 'text', text: JSON.stringify({
              applied: Object.keys(updates).filter(k => ['profile', 'lesson', 'playbook', 'bias'].includes(k)),
              project: distillProject,
              promptHistory: { analysed: analysed.length, evicted },
            }) }] };
          }

          // Phase 1: hand back the prompt and the ids it covers.
          const staged = promptLogSvc.stagedForAnalysis();
          const recent = memSvc.recall({ query: '', project: distillProject, limit: 50 });
          if (staged.length === 0 && recent.length === 0) {
            return { content: [{ type: 'text', text: JSON.stringify({
              nothingToDistill: true,
              project: distillProject,
              message: 'No staged prompt history and no memories for this project — nothing to synthesize.',
            }) }] };
          }
          return { content: [{ type: 'text', text: JSON.stringify({
            prompt: buildDistillPrompt(recent, getExistingInsights(distillProject), staged),
            promptLogIds: staged.map(p => p.id),
            covers: { memories: recent.length, promptHistory: staged.length },
            next: 'Synthesize the JSON the prompt asks for, then call session distill again with `result` and these `prompt_log_ids`.',
          }) }] };
        }

        case 'recover': {
          const sess = args.id
            ? sessSvc.recoverSession(args.id)
            : args.project ? sessSvc.getActiveSession(args.project) : null;
          return {
            content: [{ type: 'text', text: JSON.stringify(sess ? {
              id: sess.id, project: sess.project, status: sess.status, startedAt: sess.startedAt,
              activeTasks: sess.activeTasks, pendingDecisions: sess.pendingDecisions,
              touchedFiles: sess.touchedFiles, summary: sess.summary,
            } : { message: 'No session found.' }) }],
          };
        }

        default:
          return { content: [{ type: 'text', text: JSON.stringify({ error: `Unknown action: ${args.action}` }) }] };
      }
    },
  );

  // ── axon ──────────────────────────────────────────────────────────────────
  // Team coordination: contributors, work decomposition, assignment, status.

  server.tool(
    'axon',
    'Coordinate a development team — register contributors, decompose specs into ranked work packages, assign tasks, track progress.',
    {
      action: z.enum([
        'session_start',
        'contributor_add',
        'spec_sync',
        'milestone_add',
        'decompose',
        'assign',
        'complete',
        'request_merge',
        'resolve_merge',
        'merges',
        'status',
        'queue',
      ]).describe(
        'session_start=register-this-session-and-claim-next-work(idempotent; call from a SessionStart hook) | ' +
        'contributor_add=register-dev | spec_sync=read-spec-files | milestone_add=create-milestone | ' +
        'decompose=break-spec-into-ranked-packages | assign=assign-next-unblocked-package | ' +
        'complete=mark-work-locally-done | request_merge=submit-for-merger-review | ' +
        'resolve_merge=approve-or-reject-merge | merges=list-merge-requests | ' +
        'status=full-team-dashboard | queue=ranked-work-queue',
      ),
      project: z.string().optional().describe('Project identifier'),

      // contributor_add
      name:         z.string().optional().describe('Contributor full name'),
      email:        z.string().optional(),
      skills:       z.array(z.string()).optional().describe('Skill tags, e.g. ["typescript","testing"]'),
      role:         z.enum(['specwright', 'builder', 'merger', 'verifier', 'watcher']).optional()
                      .describe('specwright=spec/ADR | builder=implement | merger=integrate | verifier=test/score | watcher=monitor'),
      bandwidth:    z.number().optional().describe('Available hours per week'),

      // decompose — AI provides the breakdown, Axon ranks and persists it
      packages: z.array(z.object({
        title:        z.string().describe('Short unique title'),
        description:  z.string().describe('What needs to be done'),
        spec_section: z.string().optional().describe('Spec or ADR reference'),
        role_required: z.enum(['specwright', 'builder', 'merger', 'verifier', 'watcher']),
        depends_on:   z.array(z.string()).optional().describe('Titles of packages this must wait for'),
      })).optional().describe('Work packages to decompose — AI derives these from spec+state gap'),

      // spec_sync
      project_dir: z.string().optional().describe('Absolute path to repo root for spec_sync'),

      // milestone_add
      milestone_title:        z.string().optional(),
      milestone_description:  z.string().optional(),
      milestone_spec_section: z.string().optional(),

      // decompose
      milestone_id: z.string().optional().describe('Parent milestone ID to attach packages to'),

      // assign / complete / availability
      id:              z.string().optional().describe('Work package ID, merge request ID, or contributor ID'),
      contributor_id:  z.string().optional().describe('Force-assign to this contributor'),
      role_filter:     z.enum(['specwright', 'builder', 'merger', 'verifier', 'watcher']).optional()
                         .describe('Only consider packages requiring this role'),
      availability:    z.enum(['available', 'busy', 'offline']).optional()
                         .describe('Update contributor availability state'),

      // request_merge
      branch_name:       z.string().optional().describe('Git branch name'),
      forgecraft_score:  z.number().optional().describe('ForgeCraft verify totalScore (0–14)'),
      forgecraft_tier:   z.number().optional().describe('ForgeCraft GS maturity tier (1–5)'),
      forgecraft_pass:   z.boolean().optional().describe('Whether ForgeCraft verify passed'),
      forgecraft_report: z.string().optional().describe('Full ForgeCraft verify report text'),

      // resolve_merge
      approve:          z.boolean().optional().describe('true=approve, false=reject'),
      rejection_reason: z.string().optional(),

      // merges filter
      merge_status: z.enum(['pending', 'approved', 'rejected']).optional(),
    },
    async (args) => {
      const config = getConfig();
      if (!config.teamToken) {
        return { content: [{ type: 'text', text: JSON.stringify({
          error: 'Axon requires a Chronicle Team license. Add teamToken to ~/.chronicle/config.json. Generate one with: chronicle-mcp generate-token --team <slug>',
        }) }] };
      }
      if (!config.teamId) {
        return { content: [{ type: 'text', text: JSON.stringify({
          error: 'Axon requires teamId in ~/.chronicle/config.json.',
        }) }] };
      }
      const tokenOk = await validateTeamToken(config.teamToken, config.railwayUrl, config.teamId);
      if (!tokenOk) {
        return { content: [{ type: 'text', text: JSON.stringify({
          error: 'Invalid or revoked teamToken. Generate a new one with: chronicle-mcp generate-token --team <slug>',
        }) }] };
      }

      const project = args.project ?? 'default';

      // Pull latest team state from Railway before any read or write.
      // Fire-and-forget on write actions — response is not blocked.
      const isRead = args.action === 'status' || args.action === 'queue' || args.action === 'merges';
      if (isRead) {
        await syncCoordination(project).catch(() => { /* offline — use local cache */ });
      }

      switch (args.action) {

        /**
         * The trigger the queue was missing.
         *
         * Every other action here waits to be called. `decompose` and `assign` have existed
         * since April and the coordination tables have never held a row, because coordinating
         * people means a person has to remember, and nobody did. This is the one action meant
         * to be called by a hook rather than by a decision: a session starts, says where it is
         * and what it can do, and gets back either work or nothing.
         *
         * Idempotent, because a SessionStart hook fires on every session.
         *
         * Returns `{ assigned: false }` rather than an error when the queue is empty — the
         * common case is nothing to do, and a hook that reports a failure every time a session
         * starts is a hook a user turns off.
         */
        case 'session_start': {
          const repoPath = args.project_dir ?? process.cwd();
          /**
           * Every other action falls back to the literal string `default` when no project is
           * given, which is harmless for a caller that always passes one. A hook does not: it
           * knows the directory, not the project name. So this action resolves identity from the
           * directory using the same rule the rest of Chronicle uses (ADR-018 §2) — otherwise
           * every session in every repository would register under one project called `default`.
           */
          const sessionProject = args.project ?? resolveProjectIdentity(repoPath).id;
          const contributor = coordSvc.registerSession({
            project: sessionProject,
            repoPath,
            role: (args.role ?? 'builder') as ContributorRole,
          });

          const claimed = coordSvc.assignNext({
            contributorId: contributor.id,
            roleFilter: args.role_filter as ContributorRole | undefined,
          });

          syncCoordination(sessionProject).catch(() => {});

          if (!claimed) {
            return { content: [{ type: 'text', text: JSON.stringify({
              assigned: false,
              contributor_id: contributor.id,
              message: 'Registered. No unblocked work is waiting for this role in any project.',
            }) }] };
          }

          return { content: [{ type: 'text', text: JSON.stringify({
            assigned: true,
            contributor_id: contributor.id,
            work_package: claimed.workPackage,
            required_branch: claimed.requiredBranch,
            // The package names its own project; a session may claim work for a repository
            // it is not sitting in, and has to be told so rather than assume it is here.
            work_is_in_project: claimed.workPackage.project,
            same_repo: claimed.workPackage.project === sessionProject,
          }) }] };
        }

        case 'contributor_add': {
          const contributor = coordSvc.addContributor({
            project,
            name: args.name ?? 'Unknown',
            email: args.email,
            skills: args.skills ?? [],
            role: (args.role ?? 'builder') as ContributorRole,
            bandwidthHoursPerWeek: args.bandwidth ?? 20,
          });
          syncCoordination(project).catch(() => {});
          return { content: [{ type: 'text', text: JSON.stringify(contributor) }] };
        }

        case 'spec_sync': {
          if (!args.project_dir) {
            return { content: [{ type: 'text', text: JSON.stringify({ error: 'project_dir required for spec_sync' }) }] };
          }
          const sync = coordSvc.syncSpec(args.project_dir);
          return { content: [{ type: 'text', text: JSON.stringify(sync) }] };
        }

        case 'milestone_add': {
          if (!args.milestone_title) {
            return { content: [{ type: 'text', text: JSON.stringify({ error: 'milestone_title required' }) }] };
          }
          const milestone = coordSvc.addMilestone({
            project,
            title: args.milestone_title,
            description: args.milestone_description ?? '',
            specSection: args.milestone_spec_section,
          });
          return { content: [{ type: 'text', text: JSON.stringify(milestone) }] };
        }

        case 'decompose': {
          if (!args.packages?.length) {
            return { content: [{ type: 'text', text: JSON.stringify({ error: 'packages[] required for decompose' }) }] };
          }
          const queue = coordSvc.decomposeWork({
            project,
            milestoneId: args.milestone_id,
            packages: args.packages.map(p => ({
              title: p.title,
              description: p.description,
              specSection: p.spec_section,
              roleRequired: p.role_required as ContributorRole,
              dependsOn: p.depends_on,
            })),
          });
          syncCoordination(project).catch(() => {});
          return { content: [{ type: 'text', text: JSON.stringify(queue) }] };
        }

        case 'assign': {
          const result = coordSvc.assignNext({
            project,
            contributorId: args.contributor_id,
            roleFilter: args.role_filter as ContributorRole | undefined,
          });
          if (!result) {
            return { content: [{ type: 'text', text: JSON.stringify({ message: 'No unblocked work available or no matching contributor free.' }) }] };
          }
          syncCoordination(project).catch(() => {});
          return { content: [{ type: 'text', text: JSON.stringify(result) }] };
        }

        case 'complete': {
          if (!args.id) {
            return { content: [{ type: 'text', text: JSON.stringify({ error: 'id (work package ID) required' }) }] };
          }
          const result = coordSvc.completeWork(args.id);
          syncCoordination(project).catch(() => {});
          return { content: [{ type: 'text', text: JSON.stringify(result) }] };
        }

        case 'request_merge': {
          if (!args.id || !args.branch_name || !args.contributor_id) {
            return { content: [{ type: 'text', text: JSON.stringify({ error: 'id (work_package_id), branch_name, and contributor_id required' }) }] };
          }
          const mr = coordSvc.requestMerge({
            workPackageId: args.id,
            branchName: args.branch_name,
            fromContributorId: args.contributor_id,
            forgecraftScore: args.forgecraft_score,
            forgecraftTier: args.forgecraft_tier,
            forgecraftPass: args.forgecraft_pass,
            forgecraftReport: args.forgecraft_report,
          });
          syncCoordination(project).catch(() => {});
          return { content: [{ type: 'text', text: JSON.stringify(mr) }] };
        }

        case 'resolve_merge': {
          if (!args.id || !args.contributor_id || args.approve == null) {
            return { content: [{ type: 'text', text: JSON.stringify({ error: 'id (merge_request_id), contributor_id, and approve (bool) required' }) }] };
          }
          const result = coordSvc.resolveMerge({
            mergeRequestId: args.id,
            reviewerId: args.contributor_id,
            approve: args.approve,
            rejectionReason: args.rejection_reason,
          });
          syncCoordination(project).catch(() => {});
          return { content: [{ type: 'text', text: JSON.stringify(result) }] };
        }

        case 'merges': {
          const mrs = coordSvc.listMergeRequests(
            project,
            args.merge_status as 'pending' | 'approved' | 'rejected' | undefined,
          );
          return { content: [{ type: 'text', text: JSON.stringify(mrs) }] };
        }

        case 'status': {
          const status = coordSvc.getStatus(project);
          return { content: [{ type: 'text', text: JSON.stringify(status) }] };
        }

        case 'queue': {
          const queue = coordSvc.getQueue(project);
          return { content: [{ type: 'text', text: JSON.stringify(queue) }] };
        }

        default:
          return { content: [{ type: 'text', text: JSON.stringify({ error: `Unknown action: ${args.action}` }) }] };
      }
    },
  );

  // ── team ────────────────────────────────────────────────────────────────────
  // Team knowledge: shared memories, prompt logs, insights, analytics.
  registerTeamTools(server, { teamSvc, promptLogSvc, teamSyncSvc, patternSvc, promotionSvc, teamRepo, memRepo });

  return server;
}
