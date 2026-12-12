import type { Config } from "../config.js";
import { countCanariesSince, type Db } from "../db/index.js";
import { log } from "../log.js";
import { runCanary, type CanaryClient } from "../nosana/canary.js";
import type { NosanaClient } from "../nosana/client.js";
import type { NosanaMarket } from "../nosana/types.js";
import type { InflightTracker } from "../runtime/inflight.js";
import { updateAllHostScores } from "../scoring/engine.js";

export interface SchedulerDeps {
  client: Pick<NosanaClient, "listMarkets"> & CanaryClient;
  db: Db;
  config: Pick<
    Config,
    "canaryIntervalMinutes" | "maxCanariesPerHour" | "canaryDeadlineSeconds" | "canaryImage" | "canaryMarkets"
  >;
  runCanaryFn?: typeof runCanary;
  now?: () => number;
  inflight?: InflightTracker;
}

export interface TickResult {
  attempted: number;
  succeeded: number;
  failed: number;
  timedOut: number;
  errors: number;
  skippedReason?: "rate-limit" | "no-markets" | "already-running" | "shutting-down";
}

export function createScheduler(deps: SchedulerDeps): {
  tick(): Promise<TickResult>;
  start(): void;
  stop(): void;
  isBusy(): boolean;
  waitUntilIdle(maxWaitMs: number): Promise<void>;
} {
  let isRunning = false;
  let cursor = 0;
  let intervalHandle: ReturnType<typeof setInterval> | null = null;
  const now = deps.now ?? Date.now;

  async function tick(): Promise<TickResult> {
    if (deps.inflight && !deps.inflight.isAccepting()) {
      return {
        attempted: 0,
        succeeded: 0,
        failed: 0,
        timedOut: 0,
        errors: 0,
        skippedReason: "shutting-down",
      };
    }
    if (isRunning) {
      return {
        attempted: 0,
        succeeded: 0,
        failed: 0,
        timedOut: 0,
        errors: 0,
        skippedReason: "already-running",
      };
    }
    isRunning = true;

    const result: TickResult = {
      attempted: 0,
      succeeded: 0,
      failed: 0,
      timedOut: 0,
      errors: 0,
    };

    try {
      const nowMs = now();
      const countPastHour = countCanariesSince(deps.db, nowMs - 3_600_000);
      const budget = deps.config.maxCanariesPerHour - countPastHour;

      if (budget <= 0) {
        result.skippedReason = "rate-limit";
        return result;
      }

      const allMarkets = await deps.client.listMarkets();
      let markets: NosanaMarket[];

      if (deps.config.canaryMarkets && deps.config.canaryMarkets.length > 0) {
        markets = allMarkets.filter((m) => deps.config.canaryMarkets.includes(m.slug));
      } else {
        markets = allMarkets.filter((m) => m.type === "PREMIUM");
      }

      if (markets.length === 0) {
        result.skippedReason = "no-markets";
        return result;
      }

      const count = Math.min(budget, markets.length);
      const toProbe: NosanaMarket[] = [];
      for (let i = 0; i < count; i++) {
        const market = markets[(cursor + i) % markets.length];
        if (market) {
          toProbe.push(market);
        }
      }
      cursor = (cursor + count) % markets.length;

      const executeCanary = deps.runCanaryFn ?? runCanary;

      for (const market of toProbe) {
        result.attempted++;
        try {
          const canaryRes = await executeCanary(
            {
              client: deps.client,
              db: deps.db,
              config: deps.config,
              now,
              inflight: deps.inflight,
            },
            market,
          );

          if (canaryRes.status === "success") {
            result.succeeded++;
          } else if (canaryRes.status === "failed") {
            result.failed++;
          } else if (canaryRes.status === "timeout") {
            result.timedOut++;
          }
        } catch (err: unknown) {
          result.errors++;
          log.error("canary execution failed", { market: market.slug, error: String(err) });
          const status = (err as any)?.status;
          if (status === 401 || status === 402 || status === 403) {
            break;
          }
        }
      }

      if (result.attempted > 0) {
        try {
          updateAllHostScores(deps.db, now(), deps.config.canaryDeadlineSeconds * 1000);
        } catch (err) {
          log.error("failed to update host scores", { error: String(err) });
        }
      }

      return result;
    } finally {
      isRunning = false;
      log.info("scheduler tick finished", { ...result });
    }
  }

  function start(): void {
    if (intervalHandle) return;
    // setInterval supports any integer minute interval (including 7, 25, etc.).
    // The process entrypoint also fires one tick shortly after start so the first
    // live canary does not wait a full interval.
    const intervalMs = deps.config.canaryIntervalMinutes * 60_000;
    intervalHandle = setInterval(() => {
      tick().catch((err) => log.error("tick error in scheduled execution", { error: String(err) }));
    }, intervalMs);
  }

  function stop(): void {
    if (intervalHandle) {
      clearInterval(intervalHandle);
      intervalHandle = null;
    }
  }

  function isBusy(): boolean {
    return isRunning;
  }

  async function waitUntilIdle(maxWaitMs: number): Promise<void> {
    const started = Date.now();
    while (isRunning && Date.now() - started < maxWaitMs) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  return { tick, start, stop, isBusy, waitUntilIdle };
}
