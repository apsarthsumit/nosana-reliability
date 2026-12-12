import { log } from "../log.js";
import type {
  CreateDeploymentInput,
  Deployment,
  DeploymentJob,
  NosanaJob,
  NosanaMarket,
} from "./types.js";

export class NosanaApiError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly path: string,
  ) {
    super(message);
    this.name = "NosanaApiError";
  }
}

export interface NosanaClientOptions {
  baseUrl: string;
  apiKey?: string | undefined;
  /** Per-request timeout. */
  requestTimeoutMs?: number;
  /** Extra attempts for idempotent GETs on 429/5xx/network errors. */
  retries?: number;
  fetchImpl?: typeof fetch;
}

type Method = "GET" | "POST";

export class NosanaClient {
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: NosanaClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.apiKey = opts.apiKey;
    this.timeoutMs = opts.requestTimeoutMs ?? 15_000;
    this.retries = opts.retries ?? 2;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  // ---- public reads ---------------------------------------------------

  /** All markets. Public endpoint. */
  async listMarkets(): Promise<NosanaMarket[]> {
    return this.request<NosanaMarket[]>("GET", "/markets/", { auth: false });
  }

  /** Full job record including the node that ran it. Public endpoint. */
  async getJob(address: string): Promise<NosanaJob> {
    return this.request<NosanaJob>("GET", `/jobs/${encodeURIComponent(address)}`, { auth: false });
  }

  /**
   * Result of a finished job. The API exposes the node-reported result inline
   * on the job record; node stdout lives behind ipfsResult.
   */
  async getJobResult(address: string): Promise<{ status: string | null; errors: unknown[]; ipfsResult: string | null }> {
    const job = await this.getJob(address);
    return {
      status: job.jobStatus ?? job.jobResult?.status ?? null,
      errors: job.jobResult?.errors ?? [],
      ipfsResult: job.ipfsResult ?? null,
    };
  }

  // ---- authenticated writes ------------------------------------------

  /** Create and immediately start a one-replica deployment. Spends credits. */
  async submitJob(input: CreateDeploymentInput): Promise<Deployment> {
    return this.request<Deployment>("POST", "/deployments/create", {
      auth: true,
      body: {
        name: input.name,
        market: input.market,
        replicas: 1,
        timeout: input.timeoutMinutes,
        // Required by the create-body union; SIMPLE is one-shot with a hard timeout.
        strategy: "SIMPLE",
        autostart: true,
        job_definition: input.jobDefinition,
      },
    });
  }

  async getDeployment(id: string): Promise<Deployment> {
    return this.request<Deployment>("GET", `/deployments/${encodeURIComponent(id)}`, { auth: true });
  }

  /** Jobs spawned by a deployment, newest first. */
  async listDeploymentJobs(id: string): Promise<DeploymentJob[]> {
    const res = await this.request<{ jobs: DeploymentJob[] }>(
      "GET",
      `/deployments/${encodeURIComponent(id)}/jobs?sort_order=desc&limit=10`,
      { auth: true },
    );
    return res.jobs;
  }

  async stopDeployment(id: string): Promise<void> {
    await this.request("POST", `/deployments/${encodeURIComponent(id)}/stop`, { auth: true });
  }

  // ---- transport ------------------------------------------------------

  private async request<T>(
    method: Method,
    path: string,
    opts: { auth: boolean; body?: unknown },
  ): Promise<T> {
    if (opts.auth && !this.apiKey) {
      throw new NosanaApiError("NOSANA_API_KEY is required for this call", null, path);
    }
    const maxAttempts = method === "GET" ? this.retries + 1 : 1; // never auto-retry a POST: it may spend credits twice

    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await this.fetchImpl(this.baseUrl + path, {
          method,
          headers: {
            accept: "application/json",
            ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
            ...(opts.auth ? { authorization: `Bearer ${this.apiKey}` } : {}),
          },
          body: opts.body !== undefined ? JSON.stringify(opts.body) : null,
          signal: AbortSignal.timeout(this.timeoutMs),
        });

        if (res.ok) {
          const text = await res.text();
          return (text ? JSON.parse(text) : {}) as T;
        }

        const detail = (await res.text()).slice(0, 300);
        const err = new NosanaApiError(`${method} ${path} -> ${res.status}: ${detail}`, res.status, path);
        if (res.status === 429 || res.status >= 500) {
          lastErr = err;
        } else {
          throw err; // 4xx is not retryable
        }
      } catch (e) {
        if (e instanceof NosanaApiError && e.status !== null && e.status !== 429 && e.status < 500) throw e;
        lastErr = e instanceof NosanaApiError ? e : new NosanaApiError(`${method} ${path} failed: ${String(e)}`, null, path);
      }

      if (attempt < maxAttempts) {
        const delay = 500 * 2 ** (attempt - 1);
        log.warn("nosana request failed, retrying", { path, attempt, delayMs: delay, error: String(lastErr) });
        await new Promise((r) => setTimeout(r, delay));
      }
    }
    throw lastErr;
  }
}
