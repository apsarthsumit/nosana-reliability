import Link from 'next/link';
import { getHosts, getMarkets } from '../lib/api';
import { pct, seconds, relativeTime, shortenId } from '../lib/format';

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

export default async function HomePage() {
  const now = Date.now();
  const [hostsResult, marketsResult] = await Promise.all([
    getHosts({ limit: 500 }),
    getMarkets(),
  ]);

  const hostsError = !hostsResult.ok ? hostsResult.error : null;
  const marketsError = !marketsResult.ok ? marketsResult.error : null;

  const hosts = hostsResult.ok ? hostsResult.data.hosts : [];
  const markets = marketsResult.ok ? marketsResult.data.markets : [];

  let weightedSum = 0;
  let totalRunsWeight = 0;
  let latestCanaryTime = 0;

  for (const h of hosts) {
    if (h.lastSeen > latestCanaryTime) {
      latestCanaryTime = h.lastSeen;
    }
    if (h.successRate24h !== null && h.totalRuns > 0) {
      weightedSum += h.successRate24h * h.totalRuns;
      totalRunsWeight += h.totalRuns;
    }
  }

  const overallSuccess24h = totalRunsWeight > 0 ? weightedSum / totalRunsWeight : null;
  const top10Hosts = hosts.slice(0, 10);

  return (
    <div>
      <h2>Dashboard Overview</h2>
      
      <div className="explanation">
        <p>
          Reliability scores and success rates are derived from lightweight canary benchmark jobs
          executed across Nosana GPU compute nodes.
        </p>
      </div>

      {(hostsError || marketsError) && (
        <div className="notice-error" role="alert">
          Backend unreachable: {hostsError || marketsError}
        </div>
      )}

      <section className="card-grid" aria-label="Summary Statistics">
        <div className="card">
          <h3>Hosts Tracked</h3>
          <div className="value">{hostsResult.ok ? hosts.length : '—'}</div>
        </div>
        <div className="card">
          <h3>Markets Probed</h3>
          <div className="value">{marketsResult.ok ? markets.length : '—'}</div>
        </div>
        <div className="card">
          <h3>Overall 24h Success</h3>
          <div className="value">{pct(overallSuccess24h)}</div>
        </div>
        <div className="card">
          <h3>Last Canary Time</h3>
          <div className="value">{latestCanaryTime > 0 ? relativeTime(latestCanaryTime, now) : '—'}</div>
        </div>
      </section>

      <section style={{ marginTop: '2rem' }}>
        <h3>Top 10 Reliable Hosts</h3>

        {top10Hosts.length === 0 ? (
          <div className="empty-state">No canary data yet</div>
        ) : (
          <div className="table-container">
            <table>
              <caption>Top performing GPU hosts based on reliability metrics</caption>
              <thead>
                <tr>
                  <th scope="col">Rank</th>
                  <th scope="col">Host ID</th>
                  <th scope="col">GPU</th>
                  <th scope="col">Score</th>
                  <th scope="col">24h Success</th>
                  <th scope="col">7d Success</th>
                  <th scope="col">Avg Duration</th>
                  <th scope="col">Last Seen</th>
                </tr>
              </thead>
              <tbody>
                {top10Hosts.map((host, idx) => (
                  <tr key={host.id}>
                    <td>{idx + 1}</td>
                    <td title={host.id}>
                      <code>{shortenId(host.id)}</code>
                    </td>
                    <td>{host.gpuType}</td>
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

        <div style={{ marginTop: '1rem' }}>
          <Link href="/hosts" className="view-all-link">
            View all hosts &rarr;
          </Link>
        </div>
      </section>
    </div>
  );
}
