import Link from 'next/link';
import { getHosts } from '../../lib/api';
import { pct, seconds, relativeTime, shortenId } from '../../lib/format';

export const dynamic = 'force-dynamic';

function ScoreBadge({ score }: { score: number | null }) {
  if (score === null || score === undefined) {
    return (
      <span className="badge badge-null">
        — <small>unscored</small>
      </span>
    );
  }

  let colorClass = 'badge-red';
  if (score >= 80) {
    colorClass = 'badge-green';
  } else if (score >= 50) {
    colorClass = 'badge-amber';
  }

  return (
    <span className={`badge ${colorClass}`}>
      {score}
    </span>
  );
}

export default async function HostsPage(props: {
  searchParams: Promise<{ gpu?: string; min_runs?: string }>;
}) {
  const searchParams = await props.searchParams;
  const gpu = searchParams.gpu || '';
  const minRunsStr = searchParams.min_runs || '';
  const minRuns = minRunsStr ? parseInt(minRunsStr, 10) : undefined;

  const result = await getHosts({
    gpu_type: gpu || undefined,
    min_runs: Number.isNaN(minRuns) ? undefined : minRuns,
    limit: 200,
  });

  const now = Date.now();
  const hosts = result.ok ? result.data.hosts : [];

  return (
    <div>
      <h2>Host Directory</h2>
      <p style={{ color: 'var(--text-muted)', marginBottom: '1.5rem' }}>
        Filter and inspect reliability scores for up to 200 active GPU hosts.
      </p>

      <form action="/hosts" method="GET" className="filter-form">
        <div className="filter-group">
          <label htmlFor="gpu-input">GPU Type</label>
          <input
            id="gpu-input"
            type="text"
            name="gpu"
            defaultValue={gpu}
            placeholder="e.g. RTX 4090"
          />
        </div>

        <div className="filter-group">
          <label htmlFor="min-runs-select">Minimum Runs</label>
          <select
            id="min-runs-select"
            name="min_runs"
            defaultValue={minRunsStr || '1'}
          >
            <option value="1">1 run</option>
            <option value="3">3 runs</option>
            <option value="10">10 runs</option>
          </select>
        </div>

        <button type="submit" className="btn btn-primary">
          Filter
        </button>
        <Link href="/hosts" className="btn btn-secondary">
          Clear filter
        </Link>
      </form>

      {!result.ok && (
        <div className="notice-error" role="alert">
          Backend unreachable: {result.error}
        </div>
      )}

      {result.ok && hosts.length === 0 ? (
        <div className="empty-state">No canary data yet</div>
      ) : (
        <div className="table-container">
          <table>
            <caption>List of GPU hosts sorted by reliability score</caption>
            <thead>
              <tr>
                <th scope="col">#</th>
                <th scope="col">Host ID</th>
                <th scope="col">GPU</th>
                <th scope="col">Market</th>
                <th scope="col">Score</th>
                <th scope="col">24h Success</th>
                <th scope="col">7d Success</th>
                <th scope="col">Avg Duration</th>
                <th scope="col">Last Seen</th>
              </tr>
            </thead>
            <tbody>
              {hosts.map((host, idx) => (
                <tr key={host.id}>
                  <td>{idx + 1}</td>
                  <td title={host.id}>
                    <code>{shortenId(host.id)}</code>
                  </td>
                  <td>{host.gpuType}</td>
                  <td>{host.market}</td>
                  <td>
                    <ScoreBadge score={host.reliabilityScore} />
                  </td>
                  <td>{pct(host.successRate24h)}</td>
                  <td>{pct(host.successRate7d)}</td>
                  <td>{seconds(host.avgDurationMs)}</td>
                  <td>{relativeTime(host.lastSeen, now)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
