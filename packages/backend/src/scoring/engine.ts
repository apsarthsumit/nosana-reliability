import type { Db } from "../db/index.js";

export interface ReliabilityScoreInput {
  successRate24h: number | null;
  successRate7d: number | null;
  avgDurationMs: number | null;
  runs24h: number;
  runs7d: number;
  deadlineMs: number;
}

export interface HostScoreRow {
  host_id: string;
  success_rate_24h: number | null;
  success_rate_7d: number | null;
  avg_duration_ms: number | null;
  last_updated: number;
  reliability_score: number;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Computes host reliability score from 0 to 100.
 * Omitted (null) metrics have their weight redistributed to available metrics.
 */
export function computeReliabilityScore(input: ReliabilityScoreInput): number {
  let weightedSum = 0;
  let totalWeight = 0;

  if (input.successRate24h !== null) {
    // Shrink rate toward 0.5 using 3 pseudo-runs prior
    const successes = input.successRate24h * input.runs24h;
    const smoothed24h = (successes + 1.5) / (input.runs24h + 3);
    weightedSum += smoothed24h * 0.5;
    totalWeight += 0.5;
  }

  if (input.successRate7d !== null) {
    const successes = input.successRate7d * input.runs7d;
    const smoothed7d = (successes + 1.5) / (input.runs7d + 3);
    weightedSum += smoothed7d * 0.3;
    totalWeight += 0.3;
  }

  if (input.avgDurationMs !== null) {
    let speedScore = 0;
    if (input.deadlineMs > 0) {
      const minThreshold = 0.25 * input.deadlineMs;
      const maxThreshold = input.deadlineMs;

      if (input.avgDurationMs <= minThreshold) {
        speedScore = 1;
      } else if (input.avgDurationMs >= maxThreshold) {
        speedScore = 0;
      } else {
        speedScore = (maxThreshold - input.avgDurationMs) / (maxThreshold - minThreshold);
        speedScore = Math.max(0, Math.min(1, speedScore));
      }
    }
    weightedSum += speedScore * 0.2;
    totalWeight += 0.2;
  }

  if (totalWeight === 0) {
    return 0;
  }

  return (weightedSum / totalWeight) * 100;
}

/**
 * Recomputes and UPSERTs scores for hosts active within the last 7 days.
 * Returns the total number of host scores updated.
 */
export function updateAllHostScores(db: Db, nowMs: number, deadlineMs: number): number {
  const cutoff7d = nowMs - 7 * MS_PER_DAY;
  const cutoff24h = nowMs - MS_PER_DAY;

  const rows = db.prepare(`
    SELECT host_id, status, duration_ms, created_at
    FROM canary_runs
    WHERE created_at >= ? AND host_id IS NOT NULL
  `).all(cutoff7d) as Array<{
    host_id: string;
    status: string;
    duration_ms: number;
    created_at: number;
  }>;

  const hostRuns = new Map<string, typeof rows>();
  for (const row of rows) {
    let list = hostRuns.get(row.host_id);
    if (!list) {
      list = [];
      hostRuns.set(row.host_id, list);
    }
    list.push(row);
  }

  const upsertStmt = db.prepare(`
    INSERT INTO host_scores (host_id, success_rate_24h, success_rate_7d, avg_duration_ms, last_updated, reliability_score)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(host_id) DO UPDATE SET
      success_rate_24h = excluded.success_rate_24h,
      success_rate_7d = excluded.success_rate_7d,
      avg_duration_ms = excluded.avg_duration_ms,
      last_updated = excluded.last_updated,
      reliability_score = excluded.reliability_score
  `);

  const tx = db.transaction(() => {
    for (const [hostId, runs] of hostRuns) {
      const runs7d = runs.length;
      const successes7d = runs.filter((r) => r.status === "success").length;
      const successRate7d = runs7d > 0 ? successes7d / runs7d : null;

      const runs24hList = runs.filter((r) => r.created_at >= cutoff24h);
      const runs24h = runs24hList.length;
      const successes24h = runs24hList.filter((r) => r.status === "success").length;
      const successRate24h = runs24h > 0 ? successes24h / runs24h : null;

      const successfulRuns7d = runs.filter((r) => r.status === "success");
      const avgDurationMs = successfulRuns7d.length > 0
        ? successfulRuns7d.reduce((acc, r) => acc + r.duration_ms, 0) / successfulRuns7d.length
        : null;

      const reliabilityScore = computeReliabilityScore({
        successRate24h,
        successRate7d,
        avgDurationMs,
        runs24h,
        runs7d,
        deadlineMs,
      });

      upsertStmt.run(
        hostId,
        successRate24h,
        successRate7d,
        avgDurationMs,
        nowMs,
        reliabilityScore,
      );
    }
  });

  tx();
  return hostRuns.size;
}

/**
 * Returns score record for a given hostId, or undefined if absent.
 */
export function getHostScore(db: Db, hostId: string): HostScoreRow | undefined {
  return db.prepare("SELECT * FROM host_scores WHERE host_id = ?").get(hostId) as HostScoreRow | undefined;
}
