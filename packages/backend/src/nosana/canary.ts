import { randomUUID } from "node:crypto";
import { recordCanaryRun, recordCanarySubmission, type CanaryStatus, type Db } from "../db/index.js";
import { log } from "../log.js";
import type { Config } from "../config.js";
import type { InflightTracker } from "../runtime/inflight.js";
import type { NosanaClient } from "./client.js";
import { JOB_STATE, type JobDefinition, type NosanaJob, type NosanaMarket } from "./types.js";

export type CanaryClient = Pick<NosanaClient, "submitJob" | "listDeploymentJobs" | "getJob" | "stopDeployment">;

export interface CanaryDeps {
  client: CanaryClient;
  db: Db;
  config: Pick<Config, "canaryDeadlineSeconds" | "canaryImage">;
  /** Injectable for tests. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
  inflight?: InflightTracker;
}

export interface CanaryResult {
  status: CanaryStatus;
  hostId: string | null;
  market: string;
  gpuType: string;
  durationMs: number;
  error: string | null;
  jobId: string | null;
  deploymentId: string;
}

/** Smallest useful job: start a container, print a line, exit 0. */
export function buildCanaryJobDefinition(image: string): JobDefinition {
  return {
    version: "0.1",
    type: "container",
    meta: { trigger: "cli", purpose: "nosana-reliability canary" },
    ops: [
      {
        type: "container/run",
        id: "canary",
        args: { image, cmd: ["sh", "-c", "echo canary-ok"] },
      },
    ],
  };
}

const TERMINAL = new Set<string>(["COMPLETED", "STOPPED"]);

/**
 * Nosana credit-paid jobs must have a platform timeout of at least 3000 seconds.
 * 60 minutes = 3600 seconds. Local polling still uses CANARY_DEADLINE_SECONDS
 * and stopDeployment if the canary is abandoned early.
 */
export const CANARY_PLATFORM_TIMEOUT_MINUTES = 60;
export const CANARY_PLATFORM_TIMEOUT_SECONDS = CANARY_PLATFORM_TIMEOUT_MINUTES * 60;

/**
 * Run one canary against one market and record the outcome.
 *
 * Attribution rule: a canary that never left the queue is recorded with no
 * host, because it measures market capacity, not any host. A canary that was
 * running on a node when the deadline hit is charged to that node.
 *
 * Errors from submitting the deployment (bad key, no credits, 4xx) propagate
 * and are NOT recorded: they are ours, not the host's.
 */
export async function runCanary(deps: CanaryDeps, market: NosanaMarket): Promise<CanaryResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = deps.pollIntervalMs ?? 3_000;
  const deadlineMs = deps.config.canaryDeadlineSeconds * 1000;

  const startedAt = now();
  // Platform ceiling must satisfy Nosana's 3000s credit-job minimum.
  // Local CANARY_DEADLINE_SECONDS still decides when we stop polling and call stopDeployment.
  const timeoutMinutes = CANARY_PLATFORM_TIMEOUT_MINUTES;

  const deployment = await deps.client.submitJob({
    name: `canary-${market.slug}-${randomUUID().slice(0, 8)}`,
    market: market.address,
    jobDefinition: buildCanaryJobDefinition(deps.config.canaryImage),
    timeoutMinutes,
  });
  recordCanarySubmission(deps.db, {
    deploymentId: deployment.id,
    market: market.address,
    createdAt: startedAt,
  });
  deps.inflight?.add(deployment.id);
  log.info("canary submitted", { deployment: deployment.id, market: market.slug });

  let jobAddress: string | null = null;
  let node: string | null = null;
  let finished = false;
  let succeeded = false;

  try {
    while (now() - startedAt < deadlineMs) {
      try {
        const jobs = await deps.client.listDeploymentJobs(deployment.id);
        const latest = jobs[0];
        if (latest) {
          jobAddress = latest.job;
          node = latest.node ?? node;
          if (TERMINAL.has(latest.state)) {
            finished = true;
            break;
          }
        }
      } catch (e) {
        // Transient API trouble must not be scored against the host; keep polling until the deadline.
        log.warn("canary poll failed", { deployment: deployment.id, error: String(e) });
      }
      await sleep(pollMs);
    }

    const durationMs = now() - startedAt;
    let status: CanaryStatus;
    let error: string | null = null;

    if (!finished) {
      status = "timeout";
      error = node
        ? `still not finished after ${deps.config.canaryDeadlineSeconds}s on node ${node}`
        : `never left the queue within ${deps.config.canaryDeadlineSeconds}s`;
    } else {
      const job = await getJobSafe(deps.client, jobAddress!);
      node = job?.node ?? node;
      const ok = job !== null && job.state === JOB_STATE.COMPLETED && (job.jobStatus ?? job.jobResult?.status) === "success";
      status = ok ? "success" : "failed";
      succeeded = ok;
      if (!ok) error = describeFailure(job);
    }

    const result: CanaryResult = {
      status,
      hostId: node,
      market: market.address,
      gpuType: market.name,
      durationMs,
      error,
      jobId: jobAddress,
      deploymentId: deployment.id,
    };
    recordCanaryRun(deps.db, {
      hostId: result.hostId,
      market: result.market,
      gpuType: result.gpuType,
      status,
      durationMs,
      error,
      jobId: jobAddress,
    });
    log.info("canary finished", { deployment: deployment.id, status, host: node, durationMs });
    return result;
  } finally {
    // Stop failed/timeout/crash paths so replicas stop spending. Successful canaries are left as-is.
    if (!succeeded) {
      await deps.client.stopDeployment(deployment.id).catch((e) =>
        log.error("failed to stop canary deployment", { deployment: deployment.id, error: String(e) }),
      );
    }
    deps.inflight?.remove(deployment.id);
  }
}

async function getJobSafe(client: CanaryClient, address: string): Promise<NosanaJob | null> {
  try {
    return await client.getJob(address);
  } catch (e) {
    log.warn("could not fetch finished canary job", { address, error: String(e) });
    return null;
  }
}

function describeFailure(job: NosanaJob | null): string {
  if (!job) return "job finished but its record could not be fetched";
  const errs = job.jobResult?.errors ?? [];
  if (errs.length > 0) return JSON.stringify(errs).slice(0, 500);
  return `job ended with state=${job.state} status=${job.jobStatus ?? job.jobResult?.status ?? "unknown"}`;
}
