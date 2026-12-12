import { loadConfig } from "./config.js";
import { openDb } from "./db/index.js";
import { log, setLogLevel } from "./log.js";
import { NosanaClient } from "./nosana/client.js";
import { createScheduler } from "./scheduler/canary-scheduler.js";
import { buildServer } from "./api/server.js";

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
    port: config.port,
    logLevel: config.logLevel,
    routerAttemptTimeoutSeconds: config.routerAttemptTimeoutSeconds,
  });

  const db = openDb(config.databasePath);
  const client = new NosanaClient({
    baseUrl: config.nosanaApiUrl,
    apiKey: config.nosanaApiKey,
  });

  const scheduler = createScheduler({ client, db, config });

  if (config.nosanaApiKey) {
    scheduler.start();
    log.info("Canary scheduler started");
    // First live canary: do not wait a full interval before the initial probe.
    const startupTickDelayMs = 2_000;
    setTimeout(() => {
      scheduler.tick().catch((err) =>
        log.error("startup canary tick failed", { error: String(err) }),
      );
    }, startupTickDelayMs).unref();
    log.info("startup canary tick scheduled", { delayMs: startupTickDelayMs });
  } else {
    log.warn("nosanaApiKey not set, canaries disabled and API is read-only");
  }

  const app = buildServer({ db, client, config });

  await app.listen({ port: config.port, host: "0.0.0.0" });
  log.info(`Server listening on port ${config.port}`);

  let isShuttingDown = false;
  async function shutdown(reason: string, exitCode = 0, maxWaitMs = 10000) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    log.info(`Received ${reason}, shutting down...`);

    const timer = setTimeout(() => {
      log.error("Shutdown timeout reached, forcing exit");
      process.exit(exitCode);
    }, maxWaitMs);
    timer.unref();

    try {
      scheduler.stop();
      await app.close();
      db.close();
    } catch (err) {
      log.error("Error during shutdown", { error: err });
    } finally {
      process.exit(exitCode);
    }
  }

  process.on("unhandledRejection", (reason) => {
    log.error("Unhandled rejection", { error: reason });
  });

  process.on("uncaughtException", (err) => {
    log.error("Uncaught exception", { error: err });
    shutdown("uncaughtException", 1, 5000).catch(() => process.exit(1));
  });

  process.on("SIGINT", () => {
    shutdown("SIGINT", 0, 10000).catch(() => process.exit(0));
  });
  process.on("SIGTERM", () => {
    shutdown("SIGTERM", 0, 10000).catch(() => process.exit(0));
  });
}

main().catch((err) => {
  log.error("Fatal error starting application", { error: String(err) });
  process.exit(1);
});
