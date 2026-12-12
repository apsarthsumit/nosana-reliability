import type { FastifyInstance } from "fastify";
import type { ServerDeps } from "../queries.js";
import { log } from "../../log.js";
import type { NosanaMarket } from "../../nosana/types.js";

const CACHE_TTL_MS = 60_000;

export function registerMarketRoutes(app: FastifyInstance, deps: ServerDeps): void {
  let cachedMarkets: NosanaMarket[] | null = null;
  let lastFetchTime = 0;

  app.get("/api/markets", async (_req, reply) => {
    const now = Date.now();

    if (!cachedMarkets || now - lastFetchTime >= CACHE_TTL_MS) {
      try {
        cachedMarkets = await deps.client.listMarkets();
        lastFetchTime = now;
      } catch (err) {
        log.warn("market list refresh failed", { error: String(err), serving: cachedMarkets ? "stale cache" : "nothing" });
        if (!cachedMarkets) {
          return reply.status(502).send({ error: "failed to fetch markets" });
        }
      }
    }

    const cutoff7d = now - 7 * 24 * 60 * 60 * 1000;

    const markets = cachedMarkets.map((m) => {
      const runsRow = deps.db.prepare(`
        SELECT
          COUNT(*) AS total_runs,
          SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success_runs
        FROM canary_runs
        WHERE market = ? AND created_at >= ?
      `).get(m.address, cutoff7d) as { total_runs: number; success_runs: number | null };

      const totalRuns = runsRow.total_runs;
      const successRate = totalRuns > 0 ? (runsRow.success_runs ?? 0) / totalRuns : null;

      const hostCountRow = deps.db.prepare(`
        SELECT COUNT(DISTINCT host_id) AS host_count
        FROM canary_runs
        WHERE market = ? AND created_at >= ? AND host_id IS NOT NULL
      `).get(m.address, cutoff7d) as { host_count: number };

      const avgScoreRow = deps.db.prepare(`
        SELECT AVG(hs.reliability_score) AS avg_score
        FROM host_scores hs
        WHERE hs.host_id IN (
          SELECT DISTINCT host_id
          FROM canary_runs
          WHERE market = ? AND created_at >= ? AND host_id IS NOT NULL
        ) AND hs.reliability_score IS NOT NULL
      `).get(m.address, cutoff7d) as { avg_score: number | null };

      return {
        address: m.address,
        slug: m.slug,
        name: m.name,
        type: m.type,
        hostCount: hostCountRow.host_count,
        runs: totalRuns,
        successRate,
        avgScore: avgScoreRow.avg_score ?? null,
      };
    });

    return { markets };
  });
}
