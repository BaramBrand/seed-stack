-- Seed Edge Brain scoped orchestration and asynchronous runner contract.
-- Apply manually to blackboard_db only after reviewing the migration plan.
-- New project/workspace bindings are empty and disabled by default.
-- No worker integration or route is activated by this migration.

CREATE TABLE IF NOT EXISTS workspace_project_bindings (
  binding_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL CHECK (
    project_id IN ('ssc-ai-workers','pcg','oracle-initiative','revenue_foundry')
  ),
  workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id),
  lane_role TEXT NOT NULL CHECK (lane_role IN ('primary','verifier')),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  approval_id TEXT,
  approved_by TEXT,
  approved_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE(project_id, workspace_id),
  CHECK (enabled = 0 OR (
    approval_id IS NOT NULL AND approved_by IS NOT NULL AND approved_at IS NOT NULL
  ))
);

CREATE INDEX IF NOT EXISTS idx_workspace_project_bindings_scope
  ON workspace_project_bindings(project_id, lane_role, enabled);

CREATE TABLE IF NOT EXISTS integrations (
  integration_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (
    provider IN ('github','gitlab','huggingface','kaggle','colab')
  ),
  token_sha256 TEXT NOT NULL UNIQUE CHECK (
    length(token_sha256) = 64 AND token_sha256 NOT GLOB '*[^a-f0-9]*'
  ),
  project_scopes_json TEXT NOT NULL CHECK (
    json_valid(project_scopes_json)
    AND json_type(project_scopes_json) = 'array'
    AND json_array_length(project_scopes_json) = 1
  ),
  capabilities_json TEXT NOT NULL CHECK (
    json_valid(capabilities_json) AND json_type(capabilities_json) = 'array'
  ),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending','active','revoked')
  ),
  approval_id TEXT,
  approved_by TEXT,
  approved_at INTEGER,
  last_seen_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (status <> 'active' OR (
    approval_id IS NOT NULL AND approved_by IS NOT NULL AND approved_at IS NOT NULL
  ))
);

CREATE INDEX IF NOT EXISTS idx_integrations_provider_status
  ON integrations(provider, status);

CREATE TABLE IF NOT EXISTS orchestrator_runs (
  run_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL CHECK (
    project_id IN ('ssc-ai-workers','pcg','oracle-initiative','revenue_foundry')
  ),
  prompt TEXT NOT NULL,
  role_matches_json TEXT NOT NULL CHECK (
    json_valid(role_matches_json) AND json_type(role_matches_json) = 'array'
  ),
  assigned_role_id TEXT,
  primary_workspace_id TEXT REFERENCES workspaces(workspace_id),
  verifier_workspace_id TEXT REFERENCES workspaces(workspace_id),
  integration_id TEXT REFERENCES integrations(integration_id),
  status TEXT NOT NULL DEFAULT 'awaiting_approval' CHECK (
    status IN ('awaiting_approval','queued','running','awaiting_review','completed','rejected','failed')
  ),
  idempotency_key TEXT UNIQUE,
  approval_id TEXT,
  approved_by TEXT,
  approved_at INTEGER,
  lease_token_sha256 TEXT,
  lease_generation INTEGER NOT NULL DEFAULT 0,
  lease_expires_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  output_json TEXT CHECK (output_json IS NULL OR json_valid(output_json)),
  output_sha256 TEXT,
  artifact_url TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  completed_at INTEGER,
  CHECK (status <> 'queued' OR (
    assigned_role_id IS NOT NULL
    AND primary_workspace_id IS NOT NULL
    AND verifier_workspace_id IS NOT NULL
    AND integration_id IS NOT NULL
    AND approval_id IS NOT NULL
    AND approved_by IS NOT NULL
    AND approved_at IS NOT NULL
  ))
);

CREATE INDEX IF NOT EXISTS idx_orchestrator_runs_claim
  ON orchestrator_runs(status, project_id, created_at);

CREATE INDEX IF NOT EXISTS idx_orchestrator_runs_integration
  ON orchestrator_runs(integration_id, status, created_at);

CREATE TABLE IF NOT EXISTS dispatch_outbox (
  dispatch_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestrator_runs(run_id),
  integration_id TEXT NOT NULL REFERENCES integrations(integration_id),
  provider TEXT NOT NULL CHECK (
    provider IN ('github','gitlab','huggingface','kaggle','colab')
  ),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending','sent','failed','poll_only')
  ),
  attempts INTEGER NOT NULL DEFAULT 0,
  external_reference TEXT,
  last_error TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE(run_id, integration_id)
);

CREATE INDEX IF NOT EXISTS idx_dispatch_outbox_status
  ON dispatch_outbox(status, updated_at);

CREATE TRIGGER IF NOT EXISTS workspace_project_binding_scope_guard_insert
BEFORE INSERT ON workspace_project_bindings
WHEN NEW.enabled = 1
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1
    FROM workspaces w
    WHERE w.workspace_id = NEW.workspace_id
      AND w.status = 'active'
  ) THEN RAISE(ABORT, 'workspace_not_active') END;
  SELECT CASE WHEN NEW.approval_id IS NULL OR NEW.approved_by IS NULL OR NEW.approved_at IS NULL
    THEN RAISE(ABORT, 'human_approval_required') END;
END;

CREATE TRIGGER IF NOT EXISTS workspace_project_binding_scope_guard_update
BEFORE UPDATE OF project_id, workspace_id, lane_role, enabled, approval_id, approved_by, approved_at
ON workspace_project_bindings
WHEN NEW.enabled = 1
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1
    FROM workspaces w
    WHERE w.workspace_id = NEW.workspace_id
      AND w.status = 'active'
  ) THEN RAISE(ABORT, 'workspace_not_active') END;
  SELECT CASE WHEN NEW.approval_id IS NULL OR NEW.approved_by IS NULL OR NEW.approved_at IS NULL
    THEN RAISE(ABORT, 'human_approval_required') END;
END;
