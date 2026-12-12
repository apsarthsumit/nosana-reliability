import type { FastifyInstance } from "fastify";
import type { ServerDeps } from "../queries.js";
import { parseOptionalInt } from "../queries.js";

const HOST_SELECT = `
  SELECT
    h.id,
    h.gpu_type AS gpuType,
    h.market,
    h.first_seen AS firstSeen,
    h.last_seen AS lastSeen,
    h.total_runs AS totalRuns,
    h.successful_runs AS successfulRuns,
    s.success_rate_24h AS successRate24h,
    s.success_rate_7d AS successRate7d,
    s.avg_duration_ms AS avgDurationMs,
    s.reliability_score AS reliabilityScore,
    s.last_updated AS lastUpdated
  FROM hosts h
  LEFT JOIN host_scores s ON h.id = s.host_id
`;

interface HostRecord {
  id: string;
  gpuType: string | null;
  market: string | null;
  firstSeen: number;
  lastSeen: number;
  totalRuns: number;
  successfulRuns: number;
  successRate24h: number | null;
  successRate7d: number | null;
  avgDurationMs: number | null;
  reliabilityScore: number | null;
  lastUpdated: number | null;
}

export function registerHostRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get("/api/hosts", async (req, reply) => {
    const query = (req.query as Record<string, string | undefined>) || {};

    const gpuTypeQuery = query.gpu_type?.trim();

    const limitParsed = parseOptionalInt(query.limit, 1, 500);
    if (limitParsed === "invalid") {
      return reply.status(400).send({ error: "invalid limit parameter" });
    }
    const limit = limitParsed ?? 100;

    const minRunsParsed = parseOptionalInt(query.min_runs, 0);
    if (minRunsParsed === "invalid") {
      return reply.status(400).send({ error: "invalid min_runs parameter" });
    }
    const minRuns = minRunsParsed ?? undefined;

    let sql = HOST_SELECT;

    const whereClauses: string[] = [];
    const params: (string | number)[] = [];

    if (gpuTypeQuery) {
      whereClauses.push("LOWER(h.gpu_type) LIKE LOWER(?)");
      params.push(`%${gpuTypeQuery}%`);
    }

    if (minRuns !== undefined) {
      whereClauses.push("h.total_runs >= ?");
      params.push(minRuns);
    }

    if (whereClauses.length > 0) {
      sql += " WHERE " + whereClauses.join(" AND ");
    }

    sql += " ORDER BY s.reliability_score DESC NULLS LAST, h.total_runs DESC LIMIT ?";
    params.push(limit);

    const hosts = deps.db.prepare(sql).all(...params) as HostRecord[];

    return { hosts };
  });

  app.get("/api/hosts/:id", async (req, reply) => {
    const { id } = req.params as { id: string };

    const hostRow = deps.db.prepare(`${HOST_SELECT} WHERE h.id = ?`).get(id) as HostRecord | undefined;

    if (!hostRow) {
      return reply.status(404).send({ error: "host not found" });
    }

    const runs = deps.db.prepare(`
      SELECT
        id,
        status,
        duration_ms AS durationMs,
        error,
        job_id AS jobId,
        created_at AS createdAt,
        market
      FROM canary_runs
      WHERE host_id = ?
      ORDER BY created_at DESC
      LIMIT 20
    `).all(id) as Array<{
      id: string;
      status: string;
      durationMs: number;
      error: string | null;
      jobId: string | null;
      createdAt: number;
      market: string;
    }>;

    return {
      ...hostRow,
      recentRuns: runs,
    };
  });
}
