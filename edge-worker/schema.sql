CREATE TABLE IF NOT EXISTS blackboard (
    id TEXT PRIMARY KEY,
    parent_id TEXT,
    category_tag TEXT NOT NULL,
    status TEXT DEFAULT 'PENDING',
    priority INTEGER DEFAULT 5,
    payload TEXT NOT NULL,
    result TEXT,
    worker_node TEXT,
    created_at INTEGER DEFAULT (unixepoch()),
    updated_at INTEGER DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_blackboard_status ON blackboard(status, priority DESC);

CREATE TABLE IF NOT EXISTS quota_ledger (
    provider TEXT PRIMARY KEY,
    daily_limit INTEGER NOT NULL,
    used_today INTEGER DEFAULT 0,
    rate_limited_until INTEGER DEFAULT 0,
    health_score REAL DEFAULT 1.0
);

INSERT OR IGNORE INTO quota_ledger (provider, daily_limit) VALUES
    ('GROQ', 14400),
    ('CEREBRAS', 14400),
    ('GEMINI', 1500),
    ('GH_ACTIONS', 2000),
    ('GITLAB_CI', 400);

CREATE TABLE IF NOT EXISTS workspace_fleet (cat_id INTEGER PRIMARY KEY, name TEXT NOT NULL, pair_id INTEGER NOT NULL, status TEXT DEFAULT 'ACTIVE', last_ping INTEGER DEFAULT (unixepoch()));
