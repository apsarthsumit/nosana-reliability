import { loadEnvFiles } from "./load-env.js";
import { loadConfig } from "./config.js";
import { openDb } from "./db/index.js";
import { log, setLogLevel } from "./log.js";
import { NosanaClient } from "./nosana/client.js";
import { createScheduler } from "./scheduler/canary-scheduler.js";
import { buildServer } from "./api/server.js";
import { InflightTracker, RouteGuard } from "./runtime/inflight.js";

loadEnvFiles([".env", "../../.env"]);

async function main() {
  const config = loadConfig();
  setLogLevel(config.logLevel);

  log.info("config loaded", {
    nosanaApiKey: config.nosanaApiKey ? "set" : "unset",
    nosanaApiUrl: config.nosanaApiUrl,
    canariesEnabled: Boolean(config.nosanaApiKey),
    routerEnabled: Boolean(config.routerToken && config.nosanaApiKey),
    canaryIntervalMinutes: config.canaryIntervalMinutes,
    maxCanariesPerHour: config.maxCanariesPerHour,
    canaryDeadlineSeconds: config.canaryDeadlineSeconds,
    canaryImage: config.canaryImage,
    canaryMarkets: config.canaryMarkets.length > 0 ? config.canaryMarkets : "all-PREMIUM",
    databasePath: config.databasePath,
    host: config.host,
    port: config.port,
    logLevel: config.logLevel,
    routerAttemptTimeoutSeconds: config.routerAttemptTimeoutSeconds,
  });

  const db = openDb(config.databasePath);
  const client = new NosanaClient({
    baseUrl: config.nosanaApiUrl,
    apiKey: config.nosanaApiKey,
  });

  const inflight = new InflightTracker();
  const routeGuard = new RouteGuard();
  const scheduler = createScheduler({ client, db, config, inflight });
  let startupTimer: ReturnType<typeof setTimeout> | null = null;

  if (config.nosanaApiKey) {
    scheduler.start();
    log.info("canary scheduler started");
    const startupTickDelayMs = 2_000;
    startupTimer = setTimeout(() => {
      if (!inflight.isAccepting()) return;
      scheduler.tick().catch((err) =>
        log.error("startup canary tick failed", { error: String(err) }),
      );
    }, startupTickDelayMs);
    startupTimer.unref();
    log.info("startup canary tick scheduled", { delayMs: startupTickDelayMs });
  } else {
    log.warn("NOSANA_API_KEY not set: canaries and router are disabled, API is read-only");
  }

  const app = buildServer({ db, client, config, inflight, routeGuard });

  await app.listen({ port: config.port, host: config.host });
  log.info("server listening", { host: config.host, port: config.port });

  let isShuttingDown = false;
  async function shutdown(reason: string, exitCode = 0, maxWaitMs = 30000) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    log.info("shutting down", { reason });

    const timer = setTimeout(() => {
      log.error("shutdown timed out, forcing exit");
      process.exit(exitCode);
    }, maxWaitMs);
    timer.unref();

    try {
      inflight.stopAccepting();
      if (startupTimer) clearTimeout(startupTimer);
      scheduler.stop();

      const ids = inflight.list();
      for (const id of ids) {
        await client.stopDeployment(id).catch((e) =>
          log.error("failed to stop in-flight deployment on shutdown", {
            deployment: id,
            error: String(e),
          }),
        );
      }

      await scheduler.waitUntilIdle(Math.max(5_000, maxWaitMs - 5_000));
      await app.close();
      db.close();
    } catch (err) {
      log.error("error during shutdown", { error: err });
    } finally {
      process.exit(exitCode);
    }
  }

  process.on("unhandledRejection", (reason) => {
    log.error("unhandled rejection", { error: reason });
  });

  process.on("uncaughtException", (err) => {
    log.error("uncaught exception", { error: err });
    shutdown("uncaughtException", 1, 15000).catch(() => process.exit(1));
  });

  process.on("SIGINT", () => {
    shutdown("SIGINT", 0, 30000).catch(() => process.exit(0));
  });
  process.on("SIGTERM", () => {
    shutdown("SIGTERM", 0, 30000).catch(() => process.exit(0));
  });
}

main().catch((err) => {
  log.error("fatal error starting application", { error: String(err) });
  process.exit(1);
});
