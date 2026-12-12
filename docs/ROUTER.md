# Fallback Router Specification

This document details the market ranking implementation, attempt flow, timeout rules, error handling, authentication, and limitations of the fallback router service in `packages/backend/src/router/service.ts`.

## Target Market Ranking Mechanism

The Nosana deployments API accepts a target market address rather than a specific individual host ID. The function `rankMarkets` orders markets based on historical host performance:

1. **Market Filtering**: Filters available markets to include only `PREMIUM` type markets, unless a non-premium market address is explicitly requested via the `market` request parameter.
2. **Mean Score Computation**: For each candidate market, computes the average reliability score of hosts whose last canary run was in that market:
   ```sql
   SELECT AVG(hs.reliability_score) AS mean_score
   FROM hosts h
   JOIN host_scores hs ON h.id = hs.host_id
   WHERE h.market = ? AND hs.reliability_score IS NOT NULL
   ```
3. **Ordering**:
   - Markets with computed scores are sorted in descending order of average score. Ties retain original market index ordering.
   - Unscored markets are appended after scored markets.
4. **Preferred Market Override**: If a `market` parameter is supplied and exists in the ranked list, it is moved to index 0.

## Attempt Flow and Retry Policy

The router executes job submission across up to 3 distinct target markets selected from the top of the ranked market list:

```
+-------------------------------------------------------------------+
| Select up to 3 distinct target markets from ranked list           |
+-------------------------------------------------------------------+
                                  |
                                  v
                  +-------------------------------+
                  | Attempt execution for Market  |<------------------+
                  +-------------------------------+                   |
                                  |                                   |
                                  v                                   |
                  +-------------------------------+                   |
                  | Submit Job Deployment         |                   |
                  +-------------------------------+                   |
                     /                         \                      |
      Submit Error  /                           \  Success            |
                   v                             v                    |
    +-----------------------------+   +-----------------------------+ |
    | Check status code           |   | Poll listDeploymentJobs     | |
    | 401/402/403: Stop completely|   | until finished or timeout   | |
    | Other error: Try next market|   +-----------------------------+ |
    +-----------------------------+               |                   |
                   |                              v                   |
                   |               +------------------------------+   |
                   |               | Check terminal state         |   |
                   |               | Success: Return ok: true     |   |
                   |               | Failure/Timeout: Stop dep    |---|
                   |               +------------------------------+   |
                   |                              |                   |
                   +------------------------------+-------------------+
                                                  | All tried
                                                  v
                                  +-------------------------------+
                                  | Return ok: false (HTTP 502)   |
                                  +-------------------------------+
```

For each target market:
1. Generates a unique deployment name: `route-<market_slug>-<uuid_8>`.
2. Submits the deployment using `client.submitJob()`.
3. Polls `listDeploymentJobs` every 3,000 ms until the job reaches a terminal state (`COMPLETED` or `STOPPED`) or wall-clock elapsed time reaches `ROUTER_ATTEMPT_TIMEOUT_SECONDS` (default: 600s).
4. Evaluates outcome:
   - If the job completes successfully (`state == "COMPLETED"` and status is `"success"`), the router returns `ok: true` immediately with attempt history.
   - If the job fails or times out, the router always calls `stopDeployment` to clean up platform resources (not only on timeouts) and proceeds to the next candidate market.
5. If all attempts are exhausted without success, the router returns `ok: false`.

## Timeouts

- **Attempt Timeout**: Configured via `ROUTER_ATTEMPT_TIMEOUT_SECONDS` (default: 600 seconds, minimum: 30 seconds). Governs the maximum polling duration per market attempt.
- **Platform Timeout**: Calculated as whole minutes: `Math.max(1, Math.ceil(attemptTimeoutSec / 60) + 1)` or overridden by `timeoutMinutes` (1 to 120 minutes) in the request body.
- Local polling stops at the earlier of the attempt timeout and `timeoutMinutes * 60` seconds, so the router does not wait longer than the platform allows the job to run.
- `POST /api/route` allows one in-flight request and 10 authenticated requests per rolling hour. Port 3001 should not be publicly exposed.

## Error Handling

- **Authorization and Credit Errors**: If `submitJob` throws a `NosanaApiError` with HTTP status 401 (Unauthorized), 402 (Payment Required), or 403 (Forbidden), routing halts immediately without trying remaining markets.
- **Submit Errors**: Other submission errors are caught, recorded as an attempt with status `"submit-error"`, and execution advances to the next market.
- **Polling Errors**: Transient errors when checking job status are logged as warnings and polling continues until the attempt timeout is reached.

## Authorization

`POST /api/route` requires HTTP Bearer token authentication matching the configured `ROUTER_API_TOKEN`.

If `ROUTER_API_TOKEN` or `NOSANA_API_KEY` is not defined in the environment, the endpoint returns HTTP 503 Service Unavailable.

## Request and Response Examples

### Request: `POST /api/route`

```json
{
  "jobDefinition": {
    "version": "0.1",
    "type": "container",
    "meta": {
      "trigger": "cli",
      "purpose": "production-inference"
    },
    "ops": [
      {
        "type": "container/run",
        "id": "inference-step",
        "args": {
          "image": "docker.io/library/alpine:3.20",
          "cmd": ["sh", "-c", "echo workload-complete"]
        }
      }
    ]
  },
  "timeoutMinutes": 10,
  "market": "3xR8F4kZ9mP7qW2vL5n1yT8uI4oP0aS6"
}
```

### Successful Response (HTTP 200 OK)

```json
{
  "ok": true,
  "attempts": [
    {
      "market": "3xR8F4kZ9mP7qW2vL5n1yT8uI4oP0aS6",
      "marketName": "NVIDIA RTX 4090",
      "deploymentId": "dep-8f92a1b3",
      "jobId": "job-4c5d6e7f",
      "hostId": "node-9a8b7c6d",
      "status": "success",
      "error": null,
      "durationMs": 14200
    }
  ],
  "final": {
    "market": "3xR8F4kZ9mP7qW2vL5n1yT8uI4oP0aS6",
    "marketName": "NVIDIA RTX 4090",
    "deploymentId": "dep-8f92a1b3",
    "jobId": "job-4c5d6e7f",
    "hostId": "node-9a8b7c6d",
    "status": "success",
    "error": null,
    "durationMs": 14200
  }
}
```

### Failed Response (HTTP 502 Bad Gateway)

```json
{
  "ok": false,
  "attempts": [
    {
      "market": "3xR8F4kZ9mP7qW2vL5n1yT8uI4oP0aS6",
      "marketName": "NVIDIA RTX 4090",
      "deploymentId": "dep-8f92a1b3",
      "jobId": null,
      "hostId": null,
      "status": "timeout",
      "error": "job never left the queue within 600s",
      "durationMs": 600000
    },
    {
      "market": "7yT8uI4oP0aS63xR8F4kZ9mP7qW2vL5n",
      "marketName": "NVIDIA RTX 3090",
      "deploymentId": "dep-1a2b3c4d",
      "jobId": "job-9f8e7d6c",
      "hostId": "node-1b2c3d4e",
      "status": "failed",
      "error": "job ended with state=COMPLETED status=failed",
      "durationMs": 25000
    }
  ],
  "final": {
    "market": "7yT8uI4oP0aS63xR8F4kZ9mP7qW2vL5n",
    "marketName": "NVIDIA RTX 3090",
    "deploymentId": "dep-1a2b3c4d",
    "jobId": "job-9f8e7d6c",
    "hostId": "node-1b2c3d4e",
    "status": "failed",
    "error": "job ended with state=COMPLETED status=failed",
    "durationMs": 25000
  }
}
```

## Router Limitations

- **Market-Level Targeting Only**: The Nosana API accepts market addresses, not individual node identifiers. The router ranks and selects candidate markets based on aggregate host history, but cannot guarantee execution on a specific host node within that market.
- **Attempt Ceiling**: Hardcoded limit of 3 distinct target market attempts per request.
- **Sequential Execution**: Attempts execute sequentially rather than in parallel.
