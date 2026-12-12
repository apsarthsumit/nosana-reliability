# Nosana Reliability Scoreboard and Fallback Router

This service runs small canary jobs on Nosana markets on a schedule and records which host ran each one. From those results it computes a reliability score per host and stores it in SQLite. A fallback router uses the scores to rank markets, submits your job to the best one, and tries the next market if the attempt fails. A small dashboard shows the scoreboard.

## Read this first

- Canaries and routed jobs create real deployments and **spend Nosana credits**. You need an API key with the `deployments:write` scope.
- Nosana deployments target a market, not a host. The router ranks markets by the average score of the hosts last seen in them. It cannot pin a job to one machine.
- Scores come only from this service's own canaries, not from Nosana's Benchmarks API. A failed or timed-out canary is not always the host's fault, because queue timeouts and our own stops look the same in the data. Treat the scores as rough local measurements, and be careful with hosts that have only a few runs.
- The client is written against the public Nosana REST API (markets, deployments, jobs). It has had limited live testing and no long-running production use.

## Quick start with Docker

```bash
cp .env.example .env
docker compose up -d --build
```

The dashboard is at `http://localhost:3000` and the API at `http://localhost:3001`. Without `NOSANA_API_KEY` the service is read-only: no canaries run and the router returns 503.

## First live canary

Keep the limits low for the first run.

1. Create `.env` from the template and set at least:

   ```env
   NOSANA_API_KEY=nos_your_key_here
   ROUTER_API_TOKEN=change-me-to-a-long-random-secret
   CANARY_INTERVAL_MINUTES=30
   MAX_CANARIES_PER_HOUR=2
   # Probing one PREMIUM market first is a good idea:
   # CANARY_MARKETS=your-premium-market-slug
   ```

2. Start the backend with `pnpm install && pnpm dev:backend`, or use `docker compose up -d --build`. `pnpm dev:backend` reads `.env` from the repo root. With an API key set, the scheduler runs one tick about 2 seconds after startup and then every `CANARY_INTERVAL_MINUTES`. Look for `canary submitted` and `canary finished` in the logs.

3. Check that it is up:

   ```bash
   curl -s http://localhost:3001/api/health
   # {"ok":true,"canariesEnabled":true,"routerEnabled":true}
   ```

4. Look at the results, either in the dashboard or with:

   ```bash
   curl -s http://localhost:3001/api/hosts | jq .
   curl -s http://localhost:3001/api/markets | jq .
   ```

5. Optionally, route a job:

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

### Stopping spend

- Stop the backend (`Ctrl+C` or `docker compose down`) and the scheduler stops submitting.
- To restart in read-only mode, clear `NOSANA_API_KEY` and `ROUTER_API_TOKEN` first.
- Any canary or routed attempt that does not succeed is stopped with `stopDeployment`. On SIGTERM or SIGINT the process stops taking new work and tries to stop whatever is still running. If a stop fails, Nosana still ends the deployment at its `timeoutMinutes` limit.

## Local development

You need Node.js 22 or newer and pnpm 11 or newer.

```bash
pnpm install
pnpm test           # backend tests
pnpm typecheck      # both packages
pnpm dev:backend
pnpm dev:dashboard
```

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `NOSANA_API_KEY` | (unset) | Nosana API key. Without it the service is read-only. |
| `NOSANA_API_URL` | `https://api.nosana.com` | Base URL of the Nosana REST API. |
| `CANARY_INTERVAL_MINUTES` | `10` | Minutes between canary ticks (1-1440). One more tick runs about 2s after startup when a key is set. |
| `MAX_CANARIES_PER_HOUR` | `20` | Maximum canaries created in any rolling 60 minutes (1-120). A canary counts as soon as its deployment is created. |
| `CANARY_DEADLINE_SECONDS` | `90` | How long to poll a canary before giving up and stopping it (10-900). The deployment itself gets a 3600s platform timeout, because Nosana requires at least 3000s for credit-paid jobs. |
| `CANARY_IMAGE` | `docker.io/library/alpine:3.20` | Image the canary runs. |
| `CANARY_MARKETS` | (empty) | Comma-separated market slugs to probe. Empty means all `PREMIUM` markets. |
| `DATABASE_PATH` | `./data/reliability.db` | SQLite file. |
| `HOST` | `0.0.0.0` | Address the HTTP server binds to. |
| `PORT` | `3001` | HTTP port (1-65535). |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. |
| `ROUTER_API_TOKEN` | (unset) | Bearer token for `POST /api/route`, at least 16 characters. Without it routing is disabled. |
| `ROUTER_ATTEMPT_TIMEOUT_SECONDS` | `600` | Longest the router waits on one market (30-7200). It never waits longer than the request's `timeoutMinutes`. |

## API reference

### `GET /api/health`

No auth. Returns whether canaries and the router are enabled.

```json
{ "ok": true, "canariesEnabled": false, "routerEnabled": false }
```

`canariesEnabled` is true when `NOSANA_API_KEY` is set. `routerEnabled` needs both `NOSANA_API_KEY` and `ROUTER_API_TOKEN`.

### `GET /api/hosts`

No auth. Hosts sorted by reliability score, highest first.

Query parameters, all optional:
- `gpu_type`: case-insensitive substring match on the GPU name.
- `limit`: 1 to 500, default 100.
- `min_runs`: minimum total canary runs, 0 or more.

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

Returns 400 for an invalid `limit` or `min_runs`.

### `GET /api/hosts/:id`

No auth. The same fields as above for one host, plus `recentRuns` with up to 20 recent canary runs. Returns 404 if the host is unknown.

### `GET /api/markets`

No auth. Per-market host count, run count, success rate and average score, over the last 7 days. The market list from Nosana is cached in memory for 60 seconds.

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

Returns 502 if Nosana cannot be reached and nothing is cached.

### `POST /api/route`

Requires `Authorization: Bearer <ROUTER_API_TOKEN>`. Submits a container job to the best-ranked market and falls back to the next one on failure, up to 3 markets. `market` is optional and puts that market (by address) first.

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

Returns 200 with `ok: true` on success, or 502 with `ok: false` if every attempt failed. Either way the body lists each attempt:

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

Errors:
- 400: bad request body. Each op needs a `type` and an `args.image`, and there can be at most 8 ops. `timeoutMinutes` must be an integer from 1 to 120, and `market` must be a string.
- 401: missing or wrong token.
- 429: a routed job is already running, or more than 10 route requests came in during the last hour.
- 503: `ROUTER_API_TOKEN` or `NOSANA_API_KEY` is not set, or the server is shutting down.

## Known gaps

- The router works per market because Nosana deployments cannot target a host.
- Canaries run `echo` in an Alpine container. They measure scheduling and startup, not GPU performance.
- The route limits (one job at a time, 10 per hour) and the list of running deployments live in memory, so run a single backend instance.
- The read endpoints have no auth and allow any CORS origin.
- The dashboard has an overview and a host list. There is no per-host page, even though `GET /api/hosts/:id` exists.
- The hourly canary cap counts submissions stored in our own database. It is not a limit enforced by Nosana.

## Cost control

Two settings limit canary spend: `CANARY_INTERVAL_MINUTES` sets how often a tick runs, and `MAX_CANARIES_PER_HOUR` caps how many canaries can be created in any 60 minutes, however many markets there are.

Canary deployments get a 3600s platform timeout. `CANARY_DEADLINE_SECONDS` is only how long we wait locally, and failed or timed-out canaries are stopped. If the process crashes or loses its connection before it can stop one, the platform timeout is what ends it.

## Security

- **Do not expose port 3001 publicly.** `docker compose` publishes it on `127.0.0.1` only. `POST /api/route` spends credits, so a leaked token is enough for someone to submit jobs. Keep the backend on a private network or behind a reverse proxy.
- The route token is compared in constant time (`timingSafeEqual`).
- `NOSANA_API_KEY` stays in the backend. It is never returned by the API or sent to the dashboard.
- The read endpoints are unauthenticated and send `access-control-allow-origin: *`.
- Keep `.env` out of version control.

## Project layout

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
│   │   │   ├── nosana/          # Nosana API client, canary execution, job outcome helpers
│   │   │   ├── router/          # Fallback router service and market ranking
│   │   │   ├── runtime/         # In-flight deployment tracking and route rate guard
│   │   │   ├── scheduler/       # Interval scheduler for canaries
│   │   │   ├── scoring/         # Host reliability scoring engine
│   │   │   ├── config.ts        # Environment variable parsing and defaults
│   │   │   ├── log.ts           # JSON logger with secret redaction
│   │   │   └── index.ts         # Backend service entry point
│   └── dashboard/               # Frontend dashboard application
└── docs/                        # Architecture, scoring and router documentation
```

## License

MIT. See [LICENSE](LICENSE).
