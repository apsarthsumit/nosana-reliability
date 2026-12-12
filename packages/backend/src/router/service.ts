import { randomUUID } from "node:crypto";
import type { Db } from "../db/index.js";
import type { Config } from "../config.js";
import { log } from "../log.js";
import type { InflightTracker } from "../runtime/inflight.js";
import type { NosanaClient } from "../nosana/client.js";
import { NosanaApiError } from "../nosana/client.js";
import { describeFailure, getJobSafe, isJobSuccess, TERMINAL_STATES } from "../nosana/job-outcome.js";
import type { Deployment, JobDefinition, NosanaMarket } from "../nosana/types.js";

export type RouterClient = Pick<
  NosanaClient,
  "listMarkets" | "submitJob" | "listDeploymentJobs" | "getJob" | "stopDeployment"
>;

export interface RouteRequest {
  jobDefinition: JobDefinition;
  /** Platform timeout in whole minutes. Defaults to the attempt timeout rounded up, plus one. */
  timeoutMinutes?: number;
  /** Optional preferred market ADDRESS tried first. */
  market?: string;
}

export interface Attempt {
  market: string;
  marketName: string | null;
  deploymentId: string | null;
  jobId: string | null;
  hostId: string | null;
  status: "success" | "failed" | "timeout" | "submit-error";
  error: string | null;
  durationMs: number;
}

export interface RouteResult {
  ok: boolean;
  attempts: Attempt[];
  final: Attempt | null;
}

export interface RouteDeps {
  client: RouterClient;
  db: Db;
  config: Pick<Config, "routerAttemptTimeoutSeconds">;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pollIntervalMs?: number;
  inflight?: InflightTracker;
}

/** Host scores older than this are ignored when ranking markets. */
const SCORE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Order markets for routing. Deployments target a market, not a host, so each
 * market is ranked by the mean score of the hosts last seen in it. Unscored
 * markets follow scored ones, and a preferred market is moved to the front.
 * Non-PREMIUM markets are only considered when named as preferred.
 */
export function rankMarkets(db: Db, markets: NosanaMarket[], preferred?: string, nowMs = Date.now()): NosanaMarket[] {
  const filtered = markets.filter(
    (m) => m.type === "PREMIUM" || (preferred !== undefined && m.address === preferred),
  );

  if (filtered.length === 0) return [];

  const scoredMarkets: Array<{ market: NosanaMarket; meanScore: number; originalIndex: number }> = [];
  const unscoredMarkets: Array<{ market: NosanaMarket; originalIndex: number }> = [];

  for (let i = 0; i < filtered.length; i++) {
    const m = filtered[i];
    if (!m) continue;
    const row = db.prepare(`
      SELECT AVG(hs.reliability_score) AS mean_score
      FROM hosts h
      JOIN host_scores hs ON h.id = hs.host_id
      WHERE h.market = ? AND hs.reliability_score IS NOT NULL AND hs.last_updated >= ?
    `).get(m.address, nowMs - SCORE_MAX_AGE_MS) as { mean_score: number | null } | undefined;

    const meanScore = row?.mean_score;
    if (typeof meanScore === "number" && !isNaN(meanScore)) {
      scoredMarkets.push({ market: m, meanScore, originalIndex: i });
    } else {
      unscoredMarkets.push({ market: m, originalIndex: i });
    }
  }

  scoredMarkets.sort((a, b) => {
    if (b.meanScore !== a.meanScore) {
      return b.meanScore - a.meanScore;
    }
    return a.originalIndex - b.originalIndex;
  });

  const result: NosanaMarket[] = [
    ...scoredMarkets.map((s) => s.market),
    ...unscoredMarkets.map((u) => u.market),
  ];

  if (preferred) {
    const prefIndex = result.findIndex((m) => m.address === preferred);
    if (prefIndex > 0) {
      const prefMarket = result[prefIndex];
      if (prefMarket) {
        result.splice(prefIndex, 1);
        result.unshift(prefMarket);
      }
    }
  }

  return result;
}

export async function routeJob(
  deps: RouteDeps,
  req: RouteRequest,
  maxAttempts = 3,
): Promise<RouteResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = deps.pollIntervalMs ?? 3_000;

  const attemptTimeoutSec = deps.config.routerAttemptTimeoutSeconds ?? 600;
  const defaultTimeoutMinutes = Math.max(1, Math.ceil(attemptTimeoutSec / 60) + 1);
  const timeoutMinutes = req.timeoutMinutes ?? defaultTimeoutMinutes;
  // Never poll longer than the platform is allowed to run the deployment.
  const attemptTimeoutMs = Math.min(attemptTimeoutSec * 1000, timeoutMinutes * 60_000);

  let allMarkets: NosanaMarket[] = [];
  try {
    allMarkets = await deps.client.listMarkets();
  } catch (e) {
    log.error("router failed to list markets", { error: String(e) });
  }

  const ranked = rankMarkets(deps.db, allMarkets, req.market);

  const targetMarkets: NosanaMarket[] = [];
  const seenAddresses = new Set<string>();
  for (const m of ranked) {
    if (!seenAddresses.has(m.address)) {
      seenAddresses.add(m.address);
      targetMarkets.push(m);
      if (targetMarkets.length >= maxAttempts) break;
    }
  }

  if (targetMarkets.length === 0) {
    return { ok: false, attempts: [], final: null };
  }

  const attempts: Attempt[] = [];

  for (const market of targetMarkets) {
    const startedAt = now();
    const slug = market.slug || "unknown";
    const name = `route-${slug}-${randomUUID().slice(0, 8)}`;

    let deployment: Deployment;
    try {
      deployment = await deps.client.submitJob({
        name,
        market: market.address,
        jobDefinition: req.jobDefinition,
        timeoutMinutes,
      });
      deps.inflight?.add(deployment.id);
    } catch (err) {
      const durationMs = now() - startedAt;
      const errMsg = err instanceof Error ? err.message : String(err);
      const attempt: Attempt = {
        market: market.address,
        marketName: market.name ?? null,
        deploymentId: null,
        jobId: null,
        hostId: null,
        status: "submit-error",
        error: errMsg,
        durationMs,
      };
      attempts.push(attempt);

      const errStatus = err instanceof NosanaApiError ? err.status : null;
      if (errStatus === 401 || errStatus === 402 || errStatus === 403) {
        log.warn("router submit rejected (auth or credits), not trying other markets", {
          market: market.address,
          status: errStatus,
          error: errMsg,
        });
        return { ok: false, attempts, final: attempt };
      }

      log.warn("router submit error, trying next market", { market: market.address, error: errMsg });
      continue;
    }

    let jobId: string | null = null;
    let hostId: string | null = null;
    let finished = false;

    while (now() - startedAt < attemptTimeoutMs) {
      try {
        const jobs = await deps.client.listDeploymentJobs(deployment.id);
        const latest = jobs[0];
        if (latest) {
          jobId = latest.job;
          hostId = latest.node ?? hostId;
          if (TERMINAL_STATES.has(latest.state)) {
            finished = true;
            break;
          }
        }
      } catch (e) {
        log.warn("router poll failed", { deployment: deployment.id, error: String(e) });
      }
      await sleep(pollMs);
    }

    const durationMs = now() - startedAt;
    let status: Attempt["status"];
    let error: string | null = null;

    if (!finished) {
      status = "timeout";
      error = hostId
        ? `job did not complete within ${attemptTimeoutSec}s on node ${hostId}`
        : `job never left the queue within ${attemptTimeoutSec}s`;
    } else {
      const job = await getJobSafe(deps.client, jobId);
      hostId = job?.node ?? hostId;
      const ok = isJobSuccess(job);
      status = ok ? "success" : "failed";
      if (!ok) error = describeFailure(job);
    }

    const attempt: Attempt = {
      market: market.address,
      marketName: market.name ?? null,
      deploymentId: deployment.id,
      jobId,
      hostId,
      status,
      error,
      durationMs,
    };
    attempts.push(attempt);

    if (status === "success") {
      deps.inflight?.remove(deployment.id);
      return { ok: true, attempts, final: attempt };
    }

    await deps.client.stopDeployment(deployment.id).catch((e) =>
      log.error("failed to stop router deployment", { deployment: deployment.id, error: String(e) }),
    );
    deps.inflight?.remove(deployment.id);
  }

  return { ok: false, attempts, final: attempts[attempts.length - 1] ?? null };
}
