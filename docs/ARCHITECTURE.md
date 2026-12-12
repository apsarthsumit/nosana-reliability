# Architecture

How the pieces fit together, what is stored, and what happens when a canary or routed job goes wrong.

```
                  GET /api/*                      POST /api/route
   Dashboard (:3000) ----+                              |
   Other clients --------+------------------> Fastify API (:3001)
                                                        |
        +-----------------------+-----------------------+
        |                       |                       |
 Canary scheduler        Scoring engine          Fallback router
        |                       ^                       |
        v                       |                       v
  Nosana REST API <-------- SQLite <-------------- Nosana REST API
  (deployments, jobs)     hosts, canary_runs,      (deployments, jobs)
                          host_scores,
                          canary_submissions
```

## Components

- **Dashboard**: Next.js app on port 3000. It reads the API and shows the host scoreboard.
- **API server**: Fastify on port 3001. Serves host and market stats and the authenticated `POST /api/route`.
- **Canary scheduler**: ticks every `CANARY_INTERVAL_MINUTES` with `setInterval`, and once about 2 seconds after startup when an API key is set. It enforces `MAX_CANARIES_PER_HOUR`.
- **Canary**: submits a one-replica deployment that runs `echo canary-ok` in `CANARY_IMAGE` (default `alpine:3.20`), polls it until it finishes or the deadline passes, and stores the result.
- **Scoring engine**: recomputes scores for hosts with canary runs in the last 7 days. See [SCORING.md](SCORING.md).
- **Fallback router**: ranks markets by the mean score of their hosts and tries up to 3 of them in order. See [ROUTER.md](ROUTER.md).

## Database

SQLite, at `DATABASE_PATH`. The schema is in `packages/backend/src/db/schema.ts`.

**`hosts`**: one row per node seen in a canary, with run counters.

```sql
CREATE TABLE IF NOT EXISTS hosts (
  id TEXT PRIMARY KEY,
  gpu_type TEXT,
  market TEXT,
  first_seen INTEGER,
  last_seen INTEGER,
  total_runs INTEGER DEFAULT 0,
  successful_runs INTEGER DEFAULT 0
);
```

**`canary_runs`**: one row per finished canary. `host_id` is null when the job never left the queue.

```sql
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

CREATE INDEX IF NOT EXISTS idx_canary_runs_host_created ON canary_runs (host_id, created_at);
CREATE INDEX IF NOT EXISTS idx_canary_runs_created ON canary_runs (created_at);
```

**`host_scores`**: the latest computed score per host.

```sql
CREATE TABLE IF NOT EXISTS host_scores (
  host_id TEXT PRIMARY KEY,
  success_rate_24h REAL,
  success_rate_7d REAL,
  avg_duration_ms REAL,
  last_updated INTEGER,
  reliability_score REAL   -- 0 to 100
);
```

**`canary_submissions`**: one row per canary deployment, written as soon as the deployment is created. The hourly cap counts this table, so a crash right after creation still uses up budget.

```sql
CREATE TABLE IF NOT EXISTS canary_submissions (
  id TEXT PRIMARY KEY,
  deployment_id TEXT,
  market TEXT,
  created_at INTEGER
);
```

## Who gets blamed for a timeout

When a canary is still unfinished at `CANARY_DEADLINE_SECONDS`:

- If no node ever picked it up, `host_id` is stored as null. The market was busy, which says nothing about any one host.
- If a node had picked it up, the timeout is recorded against that node.

## Hourly cap

At the start of each tick the scheduler counts `canary_submissions` rows from the last hour (`countCanariesSince`) and works out `budget = MAX_CANARIES_PER_HOUR - count`.

- With no budget left, the tick ends with `skippedReason: "rate-limit"`.
- Otherwise it probes up to `min(budget, markets)` markets, continuing from where the previous tick stopped.
- A tick that starts while another is running ends with `skippedReason: "already-running"`.

## Failure handling

- **401, 402 or 403 from Nosana**: the scheduler tick or router run stops immediately instead of retrying with a bad key or no credits.
- **Cleanup**: a canary or routed deployment that does not succeed (timeout, failed job, polling error) is stopped with `stopDeployment`. Successful ones are left alone because the job has already exited. On shutdown the process also stops every deployment it is still polling.
- **Polling errors**: logged as warnings. Polling continues until the deadline.
