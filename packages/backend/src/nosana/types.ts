// Shapes below are taken from https://api.nosana.com/api/openapi.json and from
// live responses (checked 2026-12-11). Only the fields this project reads are typed.

export interface NosanaMarket {
  address: string;
  slug: string;
  /** Human GPU name, e.g. "NVIDIA 5070". Used as gpu_type. */
  name: string;
  type: string;
  usd_reward_per_hour?: number;
  required_images?: string[];
}

/** Numeric job state from GET /jobs/{address}. */
export const JOB_STATE = { QUEUED: 0, RUNNING: 1, COMPLETED: 2, STOPPED: 3 } as const;

export interface NosanaJob {
  address: string;
  /** Host that ran the job. Null until a node picks it up. */
  node: string | null;
  market: string;
  state: number;
  /** "success" | "failed" | ... set once the node reports back. */
  jobStatus?: string | null;
  jobResult?: {
    status?: string;
    errors?: unknown[];
    startTime?: number;
    endTime?: number;
  } | null;
  ipfsResult?: string | null;
  timeStart?: number | null;
  timeEnd?: number | null;
}

export type DeploymentJobState = "QUEUED" | "RUNNING" | "COMPLETED" | "STOPPED";

/** One entry of GET /deployments/{id}/jobs. */
export interface DeploymentJob {
  job: string;
  deployment: string;
  market: string;
  node: string | null;
  state: DeploymentJobState;
  time_start: number;
}

export interface Deployment {
  id: string;
  name: string;
  market: string | null;
  status: string;
}

export interface JobDefinition {
  version: string;
  type: "container";
  meta?: Record<string, unknown>;
  ops: Array<{
    type: string;
    id: string;
    args: Record<string, unknown>;
  }>;
}

export interface CreateDeploymentInput {
  name: string;
  market: string;
  jobDefinition: JobDefinition;
  /** Whole minutes, >= 1. Hard ceiling on spend if our own stop fails. */
  timeoutMinutes: number;
}
