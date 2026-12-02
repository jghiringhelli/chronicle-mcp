/**
 * SQLite schema for Chronicle.
 */

export const SCHEMA_TABLES_SQL: string = `
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  memory_type TEXT NOT NULL,
  tier TEXT NOT NULL DEFAULT 'buffer',
  weight REAL NOT NULL DEFAULT 0.5,
  decay_rate REAL NOT NULL DEFAULT 0.1,
  access_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_accessed_at TEXT NOT NULL,
  project TEXT,
  -- Which of the three scopes this memory belongs to (ADR-018). Defaulted rather than NOT NULL
  -- without one, so a row written by an older build remains readable: an unscoped row is treated
  -- as 'project', which is DEFAULT_SCOPE.
  scope TEXT NOT NULL DEFAULT 'project',
  category TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  source TEXT,
  embedding BLOB,
  embedding_model TEXT,
  confirmed INTEGER NOT NULL DEFAULT 0,
  fact_subject TEXT,
  fact_predicate TEXT,
  device_id TEXT,
  synced_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  device TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  started_at TEXT NOT NULL,
  ended_at TEXT,
  active_tasks TEXT NOT NULL DEFAULT '[]',
  pending_decisions TEXT NOT NULL DEFAULT '[]',
  touched_files TEXT NOT NULL DEFAULT '[]',
  summary TEXT
);

CREATE TABLE IF NOT EXISTS triggers (
  id TEXT PRIMARY KEY,
  memory_id TEXT,
  action TEXT NOT NULL,
  content TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'warning',
  created_at TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS preferences (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  context TEXT,
  strength TEXT NOT NULL DEFAULT 'mild',
  project TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(key, project)
);

CREATE TABLE IF NOT EXISTS solutions (
  id TEXT PRIMARY KEY,
  problem TEXT NOT NULL,
  solution TEXT NOT NULL,
  language TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  source_project TEXT,
  source_file TEXT,
  created_at TEXT NOT NULL,
  access_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS insights (
  id TEXT PRIMARY KEY,
  insight_type TEXT NOT NULL,
  project TEXT,
  content TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.5,
  source_count INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  UNIQUE(insight_type, project)
);

CREATE TABLE IF NOT EXISTS sync_cursor (
  device_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  last_push_at TEXT,
  last_pull_at TEXT,
  memories_version INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (device_id, user_id)
);

CREATE TABLE IF NOT EXISTS contributors (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT,
  skills TEXT NOT NULL DEFAULT '[]',
  role TEXT NOT NULL,
  -- A contributor was assumed to be a person: name, email, skills, bandwidth. The queue then
  -- sat empty for five months, because coordinating people means someone has to remember to
  -- ask for an assignment, and nobody did. An AI session is the contributor that will: it
  -- starts, asks what is waiting, and does it. kind says which of the two this row is, and
  -- repo_path is where a session works -- the thing a person's row has no equivalent of.
  kind TEXT NOT NULL DEFAULT 'human',
  repo_path TEXT,
  bandwidth_hours_per_week REAL NOT NULL DEFAULT 20,
  availability TEXT NOT NULL DEFAULT 'available',
  last_active_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS work_packages (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  spec_section TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  role_required TEXT NOT NULL,
  dependencies TEXT NOT NULL DEFAULT '[]',
  priority_rank REAL NOT NULL DEFAULT 0,
  parent_id TEXT,
  is_milestone INTEGER NOT NULL DEFAULT 0,
  branch_name TEXT,
  forgecraft_score INTEGER,
  forgecraft_tier INTEGER,
  forgecraft_pass INTEGER,
  assigned_to TEXT,
  assigned_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS merge_requests (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  work_package_id TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  from_contributor_id TEXT NOT NULL,
  forgecraft_score INTEGER,
  forgecraft_tier INTEGER,
  forgecraft_pass INTEGER,
  forgecraft_report TEXT,
  approved_by TEXT,
  approved_at TEXT,
  rejected_by TEXT,
  rejected_at TEXT,
  rejection_reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assignments (
  id TEXT PRIMARY KEY,
  work_package_id TEXT NOT NULL,
  contributor_id TEXT NOT NULL,
  role TEXT NOT NULL,
  assigned_at TEXT NOT NULL,
  completed_at TEXT,
  status TEXT NOT NULL DEFAULT 'active'
);

-- ── Team knowledge cache (Axon team layer) ──────────────────────────────────
-- Local mirror of the team-shared knowledge that lives in Railway. Populated by
-- TeamSyncService on pull; read by the team tool so recall works offline.

CREATE TABLE IF NOT EXISTS team_shared_cache (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  project TEXT,
  content TEXT NOT NULL,
  memory_type TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  category TEXT,
  shared_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS team_insights_cache (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  project TEXT,
  insight_type TEXT NOT NULL,
  content TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.5,
  source_count INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS team_patterns_cache (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  project TEXT,
  pattern_type TEXT NOT NULL,
  metric TEXT NOT NULL,
  value REAL NOT NULL,
  period TEXT NOT NULL DEFAULT 'monthly',
  computed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS prompt_log_buffer (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  project TEXT,
  pattern TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'neutral',
  category TEXT NOT NULL DEFAULT 'general',
  tags TEXT NOT NULL DEFAULT '[]',
  share_content INTEGER NOT NULL DEFAULT 0,
  raw_content TEXT,
  logged_at TEXT NOT NULL,
  -- status and analysed_at are two independent lifecycles, never to be conflated (EDR-005).
  -- status: did the PATTERN reach the team.  analysed_at: has distillation read the LOCAL text.
  -- A row can be pushed and unanalysed, or analysed and unpushed; both are normal.
  status TEXT NOT NULL DEFAULT 'pending',
  analysed_at TEXT
);

CREATE TABLE IF NOT EXISTS team_sync_cursor (
  user_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  last_pull_at TEXT,
  PRIMARY KEY (user_id, team_id)
);

`;

/**
 * Index statements, kept SEPARATE from the table statements on purpose.
 *
 * `CREATE TABLE IF NOT EXISTS` does not add a column to a table that already exists, so an
 * existing database needs an ALTER between the two — and an index on a new column cannot be
 * created before the column is there. Running tables, then migrations, then indexes is what
 * makes an upgrade work on a store that predates the change.
 *
 * This was not theoretical: adding `memories.scope` broke server startup with
 * `no such column: scope` on the first database that already existed.
 */
export const SCHEMA_INDEXES_SQL: string = `
CREATE INDEX IF NOT EXISTS idx_memories_type ON memories(memory_type);
CREATE INDEX IF NOT EXISTS idx_memories_tier ON memories(tier);
CREATE INDEX IF NOT EXISTS idx_memories_project ON memories(project);
-- Recall filters on scope on every call (project scope for this repo + my person scope), so this
-- index is on the hot path, not a nicety.
CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope);
CREATE INDEX IF NOT EXISTS idx_memories_scope_project ON memories(scope, project);
CREATE INDEX IF NOT EXISTS idx_memories_weight ON memories(weight DESC);
CREATE INDEX IF NOT EXISTS idx_triggers_action ON triggers(action);
CREATE INDEX IF NOT EXISTS idx_contributors_project ON contributors(project);
-- A session identifies itself by the repository it is working in, on every start.
CREATE INDEX IF NOT EXISTS idx_contributors_repo_path ON contributors(repo_path);
CREATE INDEX IF NOT EXISTS idx_work_packages_project ON work_packages(project);
CREATE INDEX IF NOT EXISTS idx_work_packages_status ON work_packages(status);
CREATE INDEX IF NOT EXISTS idx_assignments_package ON assignments(work_package_id);
CREATE INDEX IF NOT EXISTS idx_work_packages_parent ON work_packages(parent_id);
CREATE INDEX IF NOT EXISTS idx_merge_requests_project ON merge_requests(project);
CREATE INDEX IF NOT EXISTS idx_merge_requests_status ON merge_requests(status);
CREATE INDEX IF NOT EXISTS idx_team_shared_cache_team ON team_shared_cache(team_id);
CREATE INDEX IF NOT EXISTS idx_team_shared_cache_project ON team_shared_cache(team_id, project);
CREATE INDEX IF NOT EXISTS idx_team_insights_cache_team ON team_insights_cache(team_id);
CREATE INDEX IF NOT EXISTS idx_prompt_log_buffer_status ON prompt_log_buffer(status);
`;

/** Tables and indexes together. For a fresh database, and for tests. */
export const SCHEMA_SQL: string = `${SCHEMA_TABLES_SQL}
${SCHEMA_INDEXES_SQL}`;

/**
 * Schema version, stamped into `PRAGMA user_version` so startup can skip the DDL when the database
 * is already current (see `ensureSchema`).
 *
 * **Bump this whenever SCHEMA_TABLES_SQL or SCHEMA_INDEXES_SQL changes**, and add any new column to
 * `COLUMN_MIGRATIONS` so existing databases get it. Forgetting the bump means the DDL is skipped and
 * the change silently never applies — which is why `tests/unit/infrastructure/schema.test.ts` pins
 * this number to a fingerprint of the schema text. Change the schema without bumping, and that test
 * fails with the value to use.
 *
 * 1 = the schema as of ADR-018 (memories.scope and its indexes).
 * 2 = contributors.kind and contributors.repo_path — a contributor can be an AI session.
 */
export const SCHEMA_VERSION = 4;
