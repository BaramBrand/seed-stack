-- Seed Edge Brain Complete D1 Schema (Workspaces, 290 Agents, Swarm Runs, Blackboard & Vector Pointers)

CREATE TABLE IF NOT EXISTS workspaces (
  workspace_id TEXT PRIMARY KEY,
  pair_id TEXT NOT NULL,
  lane TEXT NOT NULL,
  title TEXT NOT NULL,
  primary_agent_id TEXT NOT NULL,
  partner_agent_id TEXT NOT NULL,
  vector_namespace TEXT DEFAULT 'hybrid_768d',
  status TEXT DEFAULT 'active',
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS agents (
  agent_id TEXT PRIMARY KEY,
  role_name TEXT NOT NULL,
  system_prompt TEXT NOT NULL,
  model TEXT DEFAULT 'gemini-2.5-flash',
  allowed_tools TEXT DEFAULT '[]',
  memory_namespace TEXT DEFAULT 'global',
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS swarm_runs (
  run_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  workspace_id TEXT DEFAULT 'ws_core',
  agent_ids TEXT NOT NULL,
  total_agents INTEGER NOT NULL DEFAULT 1,
  completed_agents INTEGER NOT NULL DEFAULT 0,
  status TEXT DEFAULT 'PENDING',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS blackboard (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT DEFAULT 'single',
  session_id TEXT NOT NULL DEFAULT 'default',
  workspace_id TEXT DEFAULT 'ws_core',
  agent_id TEXT NOT NULL,
  category TEXT DEFAULT 'TASK',
  priority INTEGER DEFAULT 1,
  payload TEXT DEFAULT '{}',
  content TEXT NOT NULL,
  status TEXT DEFAULT 'PENDING',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS vector_shards (
  shard_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  memory_namespace TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_ws_lane ON workspaces(lane, pair_id);
CREATE INDEX IF NOT EXISTS idx_agents_ns ON agents(memory_namespace);
CREATE INDEX IF NOT EXISTS idx_bb_session ON blackboard(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_bb_queue ON blackboard(status, priority, created_at);
CREATE INDEX IF NOT EXISTS idx_swarm_status ON swarm_runs(status, created_at);
