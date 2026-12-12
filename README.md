# Nosana Reliability Scoreboard and Fallback Router

nosana-reliability is a service that periodically executes lightweight canary jobs on the Nosana network to monitor host node performance. It compiles canary execution results into host reliability scores stored in a local SQLite database. Using these scores, it provides a fallback router API that targets top-performing markets for job deployments.

## Status and Limits

Canary runs and job routing submit real job deployments to the Nosana platform, which consumes real Nosana credits. Operating these features requires a Nosana API key configured with the `deployments:write` permission scope.

The Nosana deployments API accepts a target market address rather than an individual host node identifier. Consequently, the router ranks and selects markets based on the average reliability score of hosts active in each market, rather than routing directly to a specific host machine.

Reliability scores are computed strictly from stored canary run history. Scores for hosts or markets with few canary samples may not accurately reflect long-term stability.

This implementation has been constructed against the public Nosana REST API specification. Beyond standard public read operations, live traffic execution has not been verified against production network deployments.

## Scoring

Scores are based only on this service’s own canary jobs. They are not taken from the Nosana Benchmarks API or from raw network job states.

A failed or timed-out canary is not necessarily the host’s or market’s fault. Client-side stops, queue timeouts, and early termination can look the same in the recorded result.

Treat these scores as indicative local measurements, not official Nosana metrics.

## Quick Start with Docker

1. Copy the environment template file:
   ```bash
   cp .env.example .env
   ```
2. Start the services using Docker Compose:
   ```bash
   docker compose up -d --build
   ```
3. Access the web dashboard at `http://localhost:3000` and the backend API at `http://localhost:3001`.

## First live canary / routed job

Canaries and `POST /api/route` submit real Nosana deployments and **spend credits**. Use a key with `deployments:write` and keep first-test limits low.

### 1. Conservative `.env` for a first test

```bash
cp .env.example .env
```

Set at least:

```env
NOSANA_API_KEY=nos_your_key_here
ROUTER_API_TOKEN=change-me-to-a-long-random-secret
CANARY_INTERVAL_MINUTES=30
MAX_CANARIES_PER_HOUR=2
# Optional but recommended: probe a single PREMIUM market slug first
# CANARY_MARKETS=your-premium-market-slug
```

### 2. Start the backend

```bash
pnpm install
pnpm dev:backend
# or: docker compose up -d --build
```

`pnpm dev:backend` loads `.env` from the repo root automatically.

When `NOSANA_API_KEY` is set, the scheduler starts and runs **one canary tick about 2 seconds after startup**, then continues on `CANARY_INTERVAL_MINUTES`. Watch logs for `canary submitted` / `canary finished`.

### 3. Health check

```bash
curl -s http://localhost:3001/api/health
# {"ok":true,"canariesEnabled":true,"routerEnabled":true}
```

### 4. Confirm canary results

```bash
curl -s http://localhost:3001/api/hosts | jq .
curl -s http://localhost:3001/api/markets | jq .
```

Or open the dashboard at `http://localhost:3000`.

### 5. Submit a routed job (optional)

```bash
curl -s -X POST http://localhost:3001/api/route \
  -H "Authorization: Bearer $ROUTER_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jobDefinition": {
      "version": "0.1",
      "type": "container",
      "meta": { "trigger": "cli", "purpose": "live-test" },
      "ops": [
        {
          "type": "container/run",
          "id": "hello",
          "args": {
            "image": "docker.io/library/alpine:3.20",
            "cmd": ["sh", "-c", "echo hello-from-router"]
          }
        }
      ]
    },
    "timeoutMinutes": 5
  }'
```

### 6. Stop spend

- Stop the backend (`Ctrl+C` or `docker compose down`) so the scheduler cannot submit more canaries.
- Unset or clear `NOSANA_API_KEY` / `ROUTER_API_TOKEN` before restarting if you only want read-only mode.
- Non-success router attempts and non-success canaries call `stopDeployment`. On SIGTERM/SIGINT the process stops accepting new work and tries to stop in-flight deployments. The Nosana platform still enforces each deployment’s `timeoutMinutes` ceiling if a local stop fails.
- **Do not expose port 3001 publicly.** Bind or firewall the backend to localhost / a private network. `POST /api/route` spends credits; a leaked token is enough to submit jobs.

`CANARY_INTERVAL_MINUTES` accepts any integer ≥ 1 (including values like 7 or 25).

## Local Development

System requirements: Node.js (v22 or higher) and pnpm (v11 or higher).

1. Install dependencies:
   ```bash
   pnpm install
   ```
2. Run test suites:
   ```bash
   pnpm test
   ```
3. Run type checking across packages:
   ```bash
   pnpm typecheck
   ```
4. Start the backend service in development mode:
   ```bash
   pnpm dev:backend
   ```
5. Start the dashboard in development mode:
   ```bash
   pnpm dev:dashboard
   ```

Note: If `NOSANA_API_KEY` is not supplied in the environment, the background canary scheduler remains disabled and all router endpoints return HTTP 503. The read-only API endpoints for host and market statistics remain fully accessible. See [First live canary / routed job](#first-live-canary--routed-job) before enabling writes.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `NOSANA_API_KEY` | (undefined) | Nosana API key for submitting deployments. Optional for read-only mode. |
| `NOSANA_API_URL` | `https://api.nosana.com` | Base URL for the Nosana REST API. |
| `CANARY_INTERVAL_MINUTES` | `10` | Interval in minutes between scheduled canary ticks (1–1440). A first tick also runs ~2s after startup when an API key is set. |
| `MAX_CANARIES_PER_HOUR` | `20` | Hard cap on submitted canaries in any rolling 60-minute window (1–120). Counted as soon as a deployment is created. |
| `CANARY_DEADLINE_SECONDS` | `90` | Local polling deadline in seconds before a canary is abandoned (10–900). Nosana credit-paid jobs require a platform timeout of at least 3000 seconds, so canaries submit a 3600-second platform timeout and call `stopDeployment` if this local deadline is hit. |
| `CANARY_IMAGE` | `docker.io/library/alpine:3.20` | Container image executed during canary runs. |
| `CANARY_MARKETS` | (empty) | Comma-separated list of market slugs to probe. If empty, defaults to probing all `PREMIUM` markets. |
| `DATABASE_PATH` | `./data/reliability.db` | File path for the SQLite database. |
| `PORT` | `3001` | HTTP server listening port (1–65535). Do not expose this port on the public internet. |
| `LOG_LEVEL` | `info` | Logging detail level (`debug`, `info`, `warn`, `error`). |
| `ROUTER_API_TOKEN` | (undefined) | Secret Bearer token required to authorize `POST /api/route` (minimum 16 characters). If unset, routing is disabled. |
| `ROUTER_ATTEMPT_TIMEOUT_SECONDS` | `600` | Maximum wall-clock seconds allowed per market deployment attempt (30–7200). Local polling never exceeds the request/platform `timeoutMinutes`. |

## API Reference

### `GET /api/health`
Checks backend service availability and whether write features are configured.

- Auth: None
- Response (200):
  ```json
  { "ok": true, "canariesEnabled": false, "routerEnabled": false }
  ```
  `canariesEnabled` is true when `NOSANA_API_KEY` is set. `routerEnabled` is true when both `NOSANA_API_KEY` and `ROUTER_API_TOKEN` are set.

### `GET /api/hosts`
Returns a list of tracked host nodes sorted by reliability score in descending order.

- Auth: None
- Query Parameters:
  - `gpu_type` (string, optional): Case-insensitive substring filter for GPU model.
  - `limit` (integer, optional): Number of host records to return (1 to 500, default: 100).
  - `min_runs` (integer, optional): Minimum total canary runs required for host inclusion (minimum: 0).
- Response (200):
  ```json
  {
    "hosts": [
      {
        "id": "node-address-1",
        "gpuType": "NVIDIA RTX 4090",
        "market": "market-address-1",
        "firstSeen": 1710000000000,
        "lastSeen": 1710086400000,
        "totalRuns": 25,
        "successfulRuns": 24,
        "successRate24h": 0.96,
        "successRate7d": 0.96,
        "avgDurationMs": 14200,
        "reliabilityScore": 91.5,
        "lastUpdated": 1710086400000
      }
    ]
  }
  ```
- Errors:
  - 400 Bad Request: Invalid `limit` or `min_runs` parameter.

### `GET /api/hosts/:id`
Retrieves detailed score breakdown and recent run history for a specific host node.

- Auth: None
- Path Parameters:
  - `id` (string, required): Host node address identifier.
- Response (200): Returns the host score object along with `recentRuns` containing up to 20 recent canary runs.
- Errors:
  - 404 Not Found: Host identifier not found in the database.

### `GET /api/markets`
Retrieves market statistics including host counts, run statistics, and average reliability scores. Results from the Nosana API are cached in memory for 60 seconds.

- Auth: None
- Response (200):
  ```json
  {
    "markets": [
      {
        "address": "market-address-1",
        "slug": "rtx-4090-market",
        "name": "NVIDIA RTX 4090",
        "type": "PREMIUM",
        "hostCount": 12,
        "runs": 150,
        "successRate": 0.98,
        "avgScore": 88.4
      }
    ]
  }
  ```
- Errors:
  - 502 Bad Gateway: Failed to fetch market list from Nosana and no cached data exists.

### `POST /api/route`
Submits a container job using market fallback routing based on reliability scores.

- Auth: Bearer token matching `ROUTER_API_TOKEN`.
- Request Body:
  ```json
  {
    "jobDefinition": {
      "version": "0.1",
      "type": "container",
      "meta": { "trigger": "cli" },
      "ops": [
        {
          "type": "container/run",
          "id": "task-1",
          "args": { "image": "docker.io/library/alpine:3.20", "cmd": ["echo", "hello"] }
        }
      ]
    },
    "timeoutMinutes": 10,
    "market": "market-address-1"
  }
  ```
- Response (200 OK on success, 502 Bad Gateway on total failure):
  ```json
  {
    "ok": true,
    "attempts": [
      {
        "market": "market-address-1",
        "marketName": "NVIDIA RTX 4090",
        "deploymentId": "deployment-uuid",
        "jobId": "job-address",
        "hostId": "node-address-1",
        "status": "success",
        "error": null,
        "durationMs": 12500
      }
    ],
    "final": {
      "market": "market-address-1",
      "marketName": "NVIDIA RTX 4090",
      "deploymentId": "deployment-uuid",
      "jobId": "job-address",
      "hostId": "node-address-1",
      "status": "success",
      "error": null,
      "durationMs": 12500
    }
  }
  ```
- Errors:
  - 400 Bad Request: Missing or invalid request body properties (`jobDefinition` ops need `type` + `args.image`, max 8 ops; `timeoutMinutes`; or `market`).
  - 401 Unauthorized: Missing or invalid Bearer token.
  - 429 Too Many Requests: Another routed job is already running, or the process exceeded 10 authenticated route requests in the last hour.
  - 502 Bad Gateway: Job execution failed across all target market attempts.
  - 503 Service Unavailable: Router disabled due to missing `ROUTER_API_TOKEN` or `NOSANA_API_KEY`, or the server is shutting down.

## Cost Control Notes

Canary executions consume real platform resources. Two environment parameters strictly control maximum spending:
- `CANARY_INTERVAL_MINUTES`: Sets the frequency of scheduler execution cycles.
- `MAX_CANARIES_PER_HOUR`: Hard ceiling enforcing the maximum number of canary jobs created within any 60-minute window regardless of market count.

Canary deployments use a 3600-second platform timeout because Nosana credit-paid jobs must be at least 3000 seconds. `CANARY_DEADLINE_SECONDS` is only the local wait; timeout and failed canaries still call `stopDeployment`. If the local process crashes or loses network connection before stopping, the platform timeout remains the backstop against runaway credit consumption.

## Security Notes

- The routing endpoint `POST /api/route` requires authentication using a Bearer token matching `ROUTER_API_TOKEN`. Token validation uses constant-time string comparison (`timingSafeEqual`) to prevent timing attacks.
- `/api/route` allows one in-flight job and at most 10 authenticated requests per rolling hour in this process.
- **Port 3001 should not be publicly exposed.** Put it behind a private network or reverse proxy.
- The `NOSANA_API_KEY` is maintained strictly on the backend server and is never exposed in API responses or sent to the web dashboard.
- Ensure `.env` is omitted from version control repositories to prevent credential exposure.
- All read endpoints (`/api/health`, `/api/hosts`, `/api/hosts/:id`, `/api/markets`) are unauthenticated and configured with open CORS headers (`access-control-allow-origin: *`) to enable frontend integration.

## Project Layout

```
.
├── .env.example                 # Template for environment configuration
├── docker-compose.yml           # Docker deployment definition
├── package.json                 # Monorepo root configuration and scripts
├── packages/
│   ├── backend/                 # Node.js TypeScript server application
│   │   ├── src/
│   │   │   ├── api/             # Fastify REST API server and route handlers
│   │   │   ├── db/              # SQLite database schema, connections, and queries
│   │   │   ├── nosana/          # Nosana API client and canary execution logic
│   │   │   ├── router/          # Fallback router service and market ranking
│   │   │   ├── scheduler/       # Background cron scheduler for canaries
│   │   │   ├── scoring/         # Host reliability scoring engine
│   │   │   ├── config.ts        # Environment variable parsing and defaults
│   │   │   └── index.ts         # Backend service entry point
│   └── dashboard/               # Frontend dashboard application
└── docs/                        # Technical architecture documentation
```

## License

This project is open-source software licensed under the [MIT License](LICENSE).
