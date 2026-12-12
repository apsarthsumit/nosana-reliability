export interface Host {
  id: string;
  gpuType: string;
  market: string;
  firstSeen: number;
  lastSeen: number;
  totalRuns: number;
  successfulRuns: number;
  successRate24h: number | null;
  successRate7d: number | null;
  avgDurationMs: number | null;
  reliabilityScore: number | null;
  lastUpdated: number;
}

export interface RecentRun {
  id: string;
  status: string;
  durationMs: number | null;
  error: string | null;
  jobId: string;
  createdAt: number;
  market: string;
}

export interface HostDetail extends Host {
  recentRuns: RecentRun[];
}

export interface Market {
  address: string;
  slug: string;
  name: string;
  type: string;
  hostCount: number;
  runs: number;
  successRate: number | null;
  avgScore: number | null;
}

export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string };

function getApiUrl(): string {
  return process.env.API_URL || 'http://localhost:3001';
}

async function fetchJson<T>(url: string): Promise<ApiResult<T>> {
  try {
    const res = await fetch(url, {
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    });

    if (!res.ok) {
      const text = await res.text();
      let errorMsg = `HTTP ${res.status} ${res.statusText}`;
      try {
        const json = JSON.parse(text);
        if (json && typeof json.error === 'string') {
          errorMsg = json.error;
        }
      } catch {
        // Fall back to default HTTP status text
      }
      return { ok: false, error: errorMsg };
    }

    const data = (await res.json()) as T;
    return { ok: true, data };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Backend unreachable';
    return { ok: false, error: message };
  }
}

export async function getHosts(params?: {
  gpu_type?: string;
  limit?: number;
  min_runs?: number;
}): Promise<ApiResult<{ hosts: Host[] }>> {
  const baseUrl = getApiUrl();
  const query = new URLSearchParams();
  if (params?.gpu_type) query.set('gpu_type', params.gpu_type);
  if (params?.limit !== undefined) query.set('limit', params.limit.toString());
  if (params?.min_runs !== undefined) query.set('min_runs', params.min_runs.toString());

  const qs = query.toString();
  const url = `${baseUrl}/api/hosts${qs ? `?${qs}` : ''}`;
  return fetchJson<{ hosts: Host[] }>(url);
}

export async function getHost(id: string): Promise<ApiResult<HostDetail>> {
  const baseUrl = getApiUrl();
  const url = `${baseUrl}/api/hosts/${encodeURIComponent(id)}`;
  return fetchJson<HostDetail>(url);
}

export async function getMarkets(): Promise<ApiResult<{ markets: Market[] }>> {
  const baseUrl = getApiUrl();
  const url = `${baseUrl}/api/markets`;
  return fetchJson<{ markets: Market[] }>(url);
}
