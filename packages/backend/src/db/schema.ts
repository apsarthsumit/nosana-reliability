export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS hosts (
  id TEXT PRIMARY KEY,
  gpu_type TEXT,
  market TEXT,
  first_seen INTEGER,
  last_seen INTEGER,
  total_runs INTEGER DEFAULT 0,
  successful_runs INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS canary_runs (
  id TEXT PRIMARY KEY,
  host_id TEXT,
  market TEXT,
  gpu_type TEXT,
  status TEXT,          -- 'success' | 'failed' | 'timeout'
  duration_ms INTEGER,
  error TEXT,
  job_id TEXT,
  created_at INTEGER
);

CREATE TABLE IF NOT EXISTS host_scores (
  host_id TEXT PRIMARY KEY,
  success_rate_24h REAL,
  success_rate_7d REAL,
  avg_duration_ms REAL,
  last_updated INTEGER,
  reliability_score REAL   -- 0 to 100
);

CREATE TABLE IF NOT EXISTS canary_submissions (
  id TEXT PRIMARY KEY,
  deployment_id TEXT,
  market TEXT,
  created_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_canary_runs_host_created ON canary_runs (host_id, created_at);
CREATE INDEX IF NOT EXISTS idx_canary_runs_created ON canary_runs (created_at);
CREATE INDEX IF NOT EXISTS idx_canary_submissions_created ON canary_submissions (created_at);
`;
