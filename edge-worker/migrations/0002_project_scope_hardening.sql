-- Project-isolation hardening for the Seed Edge Brain blackboard.
-- Requires 0001_orchestrator.sql to be applied first.
-- Every physical workspace and every primary/verifier pair belongs to at
-- most one project. Event/run rows retain project_id as first-class columns.

ALTER TABLE agent_runs ADD COLUMN project_id TEXT
  CHECK (project_id IS NULL OR project_id IN (
    'ssc-ai-workers','pcg','oracle-initiative','revenue_foundry'
  ));

ALTER TABLE blackboard_events ADD COLUMN project_id TEXT
  CHECK (project_id IS NULL OR project_id IN (
    'ssc-ai-workers','pcg','oracle-initiative','revenue_foundry'
  ));

CREATE INDEX IF NOT EXISTS idx_agent_runs_project_status_created
  ON agent_runs(project_id,status,created_at);

CREATE INDEX IF NOT EXISTS idx_blackboard_events_project_created
  ON blackboard_events(project_id,created_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_project_bindings_one_project_per_workspace
  ON workspace_project_bindings(workspace_id);

CREATE TRIGGER IF NOT EXISTS workspace_project_pair_exclusive_insert
BEFORE INSERT ON workspace_project_bindings
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1
    FROM workspaces candidate
    JOIN workspaces paired ON paired.pair_id = candidate.pair_id
    JOIN workspace_project_bindings binding ON binding.workspace_id = paired.workspace_id
    WHERE candidate.workspace_id = NEW.workspace_id
      AND binding.project_id <> NEW.project_id
  ) THEN RAISE(ABORT, 'workspace_pair_project_conflict') END;
END;

CREATE TRIGGER IF NOT EXISTS workspace_project_pair_exclusive_update
BEFORE UPDATE OF project_id, workspace_id ON workspace_project_bindings
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1
    FROM workspaces candidate
    JOIN workspaces paired ON paired.pair_id = candidate.pair_id
    JOIN workspace_project_bindings binding ON binding.workspace_id = paired.workspace_id
    WHERE candidate.workspace_id = NEW.workspace_id
      AND binding.project_id <> NEW.project_id
      AND binding.binding_id <> NEW.binding_id
  ) THEN RAISE(ABORT, 'workspace_pair_project_conflict') END;
END;
