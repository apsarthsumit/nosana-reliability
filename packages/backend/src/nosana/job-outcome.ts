import { log } from "../log.js";
import type { NosanaClient } from "./client.js";
import { JOB_STATE, type DeploymentJobState, type NosanaJob } from "./types.js";

export const TERMINAL_STATES: ReadonlySet<DeploymentJobState> = new Set(["COMPLETED", "STOPPED"]);

/** Fetch a finished job record. Returns null if the lookup fails, so one bad read is not scored as a host failure. */
export async function getJobSafe(
  client: Pick<NosanaClient, "getJob">,
  address: string | null,
): Promise<NosanaJob | null> {
  if (!address) return null;
  try {
    return await client.getJob(address);
  } catch (e) {
    log.warn("could not fetch finished job", { address, error: String(e) });
    return null;
  }
}

export function isJobSuccess(job: NosanaJob | null): boolean {
  return (
    job !== null &&
    job.state === JOB_STATE.COMPLETED &&
    (job.jobStatus ?? job.jobResult?.status) === "success"
  );
}

export function describeFailure(job: NosanaJob | null): string {
  if (!job) return "job finished but its record could not be fetched";
  const errs = job.jobResult?.errors ?? [];
  if (errs.length > 0) return JSON.stringify(errs).slice(0, 500);
  return `job ended with state=${job.state} status=${job.jobStatus ?? job.jobResult?.status ?? "unknown"}`;
}
