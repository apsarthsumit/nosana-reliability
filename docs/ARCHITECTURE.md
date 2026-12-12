# System Architecture

This document describes the component relationships, data flows, database schemas, failure mechanisms, and execution rules of the `nosana-reliability` service.

## ASCII Architecture Diagram

```
+-----------------------------------------------------------------------+
|                            External Client                            |
+-----------------------------------------------------------------------+
        |                                                 |
        | Read queries (GET /api/*)                       | Job Routing (POST /api/route)
        v                                                 v
+-------------------------------+               +-----------------------+
|         Dashboard UI          |               |      Fastify API      |
|         (Port 3000)           |               |      (Port 3001)      |
+-------------------------------+               +-----------------------+
        |                                                 |
        +-----------------------+   +---------------------+
                                |   |
                                v   v
+-----------------------------------------------------------------------+
|                         Backend Core Services                         |
|                                                                       |
|  +-------------------+  +-------------------+  +-------------------+  |
|  | Canary Scheduler  |  |  Scoring Engine   |  |  Fallback Router  |  |
|  +-------------------+  +-------------------+  +-------------------+  |
|            |                      ^                      |            |
+------------|----------------------|----------------------|------------+
             |                      |                      |
             v                      |                      v
+-----------------------------+     |     +-----------------------------+
|    Nosana Platform REST API  |     |     | SQLite Database             |
|    (https://api.nosana.com) |     |     | (reliability.db)            |
|                             |     |     |                             |
|  - Submit deployments       |     |     | - hosts                     |
|  - List deployment jobs     |     |     | - canary_runs               |
|  - Stop deployments         |     |     | - host_scores               |
+-----------------------------+     |     +-----------------------------+
             |                      |                      ^
             +----------------------+----------------------+
               Canary & Job Execution Results
```

## Component Overview

1. **Client**: External consumers interacting with the system by requesting market and host statistics via GET endpoints or submitting job definitions to `POST /api/route`.
2. **Dashboard UI**: Next.js web application running on port 3000, serving host reliability scoreboards and market analytics fetched from the Fastify API.
3. **Canary Scheduler**: Background service using `setInterval`. Executes periodic ticks based on `CANARY_INTERVAL_MINUTES` (any integer ≥ 1) and enforces rate limits via `MAX_CANARIES_PER_HOUR`. When an API key is present, the process also runs one tick ~2 seconds after startup.
4. **Canary Execution**: Submits lightweight container workloads (`alpine:3.20` executing `echo canary-ok`) to Nosana markets. Monitors deployment job status until completion or deadline expiration, and persists results.
5. **Scoring Engine**: Evaluates host performance over 24-hour and 7-day windows, applies Bayesian smoothing to success rates, calculates speed penalties, and updates host scores in SQLite.
6. **Fallback Router**: Accepts container job submission requests, ranks available markets by mean host score, and sequentially attempts execution across up to 3 candidate markets.
7. **Fastify API Server**: Exposes HTTP endpoints on port 3001 for metrics, health checks, host details, market overview, and authenticated job routing.

## Database Schema

The SQLite database (`DATABASE_PATH`) consists of three tables defined in `packages/backend/src/db/schema.ts`:

### 1. `hosts`
Tracks distinct node addresses seen during canary executions.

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

### 2. `canary_runs`
Stores execution records for individual canary runs.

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

### 3. `host_scores`
Stores calculated reliability scores and metrics per host.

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

## Canary Timeout Attribution Rules

When a canary execution exceeds `CANARY_DEADLINE_SECONDS`, the system handles host attribution based on job progress:

- **Queue Timeout (No Host Attributed)**: If a canary job never exits the queue and is never assigned to a host node (`node` is `null`), `canary_runs.host_id` is recorded as `NULL`. This reflects market queue capacity constraints rather than node failure.
- **Node Timeout (Host Attributed)**: If a canary job was assigned to a node (`node` is non-null) but fails to reach a terminal state before the deadline, `canary_runs.host_id` is set to that node identifier. The timeout is recorded against that specific host.

## Scheduler Rate Limiting

The scheduler enforces hourly spending caps before running market probes:

1. At the start of a tick, the system counts total canary runs executed in the past hour using `countCanariesSince(db, now - 3600000)`.
2. Available budget is computed from submissions recorded at deployment-create time: `budget = MAX_CANARIES_PER_HOUR - submissionsInPastHour`. A crash after create still consumes budget.
3. If `budget <= 0`, the tick aborts immediately with `skippedReason: "rate-limit"`.
4. If `budget > 0`, the tick selects up to `Math.min(budget, availableMarkets)` markets using a round-robin cursor across target markets.
5. Concurrent tick executions are prevented by an internal `isRunning` lock. If a tick is triggered while a previous tick is running, it exits with `skippedReason: "already-running"`.

## Failure Handling and Cleanup

- **Authorization and Credit Failures**: If the Nosana API returns HTTP status 401, 402, or 403 during scheduler ticks or router execution, processing stops immediately to avoid repeated unauthorized calls or unnecessary platform spend.
- **Deployment Teardown**: Whenever a canary or router deployment times out or encounters an error before reaching a terminal state (`COMPLETED` or `STOPPED`), the code calls `client.stopDeployment(deployment.id)` inside a `finally` block to stop background platform credit consumption.
- **Transient API Failures**: Temporary polling errors when checking deployment status are caught and logged as warnings; polling continues until deadline expiration.
