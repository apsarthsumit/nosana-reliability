# Router

How `POST /api/route` picks a market and what it does when an attempt fails. The code is in `packages/backend/src/router/service.ts`. The request and response format is in the [README](../README.md#post-apiroute).

## Ranking markets

A Nosana deployment targets a market address, not a host, so the router ranks markets rather than hosts. `rankMarkets` does this:

1. Keep only `PREMIUM` markets. A non-premium market is kept only if the request names it in `market`.
2. For each market, take the mean `reliability_score` of the hosts whose last canary ran in that market:

   ```sql
   SELECT AVG(hs.reliability_score) AS mean_score
   FROM hosts h
   JOIN host_scores hs ON h.id = hs.host_id
   WHERE h.market = ? AND hs.reliability_score IS NOT NULL AND hs.last_updated >= ?
   ```

   Scores last updated more than 7 days ago are ignored.
3. Sort scored markets by mean score, highest first. Ties keep the order Nosana returned them in.
4. Put markets with no score after the scored ones.
5. If the request named a `market` that is in the list, move it to the front.

## Attempts

The router takes the first 3 distinct markets from the ranking and tries them one at a time. For each market it:

1. Submits a deployment named `route-<market slug>-<8 character id>`.
2. Polls the deployment's jobs every 3 seconds until the job reaches `COMPLETED` or `STOPPED`, or the attempt timeout passes.
3. Checks the result. If the job completed with status `success`, the router returns `ok: true` straight away.
4. Otherwise it stops the deployment, whether the job failed or timed out, and moves on to the next market.

If all attempts fail it returns `ok: false`, which the API sends as a 502. Every attempt, successful or not, is listed in the response.

## Timeouts

- `ROUTER_ATTEMPT_TIMEOUT_SECONDS` (default 600, minimum 30) is the longest the router waits on one market.
- The platform timeout sent to Nosana is `timeoutMinutes` from the request, 1 to 120. If it is left out, the default is the attempt timeout rounded up to whole minutes, plus one.
- The router never polls for longer than the platform timeout.

## Errors

- A submit error with status 401, 402 or 403 ends the whole request at once. The key or the credits are the problem, so other markets would fail the same way.
- Any other submit error is recorded as an attempt with status `submit-error`, and the router moves on to the next market.
- Errors while polling are logged as warnings and polling continues until the timeout.

## Access

The request needs `Authorization: Bearer <ROUTER_API_TOKEN>`. If `ROUTER_API_TOKEN` or `NOSANA_API_KEY` is not set, the endpoint returns 503.

Only one routed job can run at a time, and the process accepts at most 10 route requests per rolling hour. Both limits are held in memory, so they reset on restart.

## Example of a failed request

The first market never got a node, and the second ran the job and it failed.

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
      "error": "job ended with state=2 status=failed",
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
    "error": "job ended with state=2 status=failed",
    "durationMs": 25000
  }
}
```

## Limits

- It targets markets, so there is no way to choose the host inside a market.
- The limit of 3 markets per request is fixed in code.
- Attempts run one after another, not in parallel.
