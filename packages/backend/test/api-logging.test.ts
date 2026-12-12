import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildServer } from "../src/api/server.js";
import { openDb } from "../src/db/index.js";
import { setLogLevel } from "../src/log.js";
import type { Config } from "../src/config.js";

const mockConfig: Config = {
  nosanaApiKey: undefined,
  nosanaApiUrl: "https://api.nosana.com",
  canaryIntervalMinutes: 10,
  maxCanariesPerHour: 20,
  canaryDeadlineSeconds: 90,
  canaryImage: "alpine:3.20",
  canaryMarkets: [],
  databasePath: ":memory:",
  host: "127.0.0.1",
  port: 3001,
  logLevel: "info",
};

describe("API Server Logging", () => {
  it("logs requests without query string, redacts tokens, omits health info logs", async () => {
    setLogLevel("info");

    const logs: string[] = [];
    const errors: string[] = [];
    const origLog = console.log;
    const origError = console.error;

    console.log = (line: string) => {
      logs.push(line);
    };
    console.error = (line: string) => {
      errors.push(line);
    };

    const db = openDb(":memory:");
    const client = {
      listMarkets: async () => [],
      submitJob: async () => {
        throw new Error("unused");
      },
      listDeploymentJobs: async () => [],
      getJob: async (address: string) => ({ address, node: null, market: "m", state: 0 }),
      stopDeployment: async () => {},
    };
    const app = buildServer({ db, client, config: mockConfig });

    try {
      // 1. Request with query string
      const res1 = await app.inject({
        method: "GET",
        url: "/api/hosts?gpu_type=secret-looking-value",
      });
      assert.equal(res1.statusCode, 200);

      const hostLog = logs.find((l) => l.includes("/api/hosts"));
      assert.ok(hostLog, "Log line for /api/hosts should exist");
      const parsedHostLog = JSON.parse(hostLog);
      assert.equal(parsedHostLog.url, "/api/hosts");
      assert.equal(parsedHostLog.statusCode, 200);
      assert.equal(
        hostLog.includes("secret-looking-value"),
        false,
        "Query string should not be logged",
      );

      logs.length = 0;
      errors.length = 0;

      // 2. Request carrying Authorization header with Nosana key
      const res2 = await app.inject({
        method: "GET",
        url: "/api/hosts",
        headers: {
          authorization: "Bearer nos_supersecretvalue123",
        },
      });
      assert.equal(res2.statusCode, 200);

      const allOutput = logs.join("\n") + errors.join("\n");
      assert.equal(
        allOutput.includes("nos_supersecretvalue123"),
        false,
        "Secret token must not appear in logs",
      );

      logs.length = 0;
      errors.length = 0;

      // 3. Request GET /api/health (should not emit info level log)
      const resHealth = await app.inject({
        method: "GET",
        url: "/api/health",
      });
      assert.equal(resHealth.statusCode, 200);

      const healthInfoLog = logs.find((l) => {
        try {
          const parsed = JSON.parse(l);
          return parsed.level === "info" && parsed.url === "/api/health";
        } catch {
          return false;
        }
      });
      assert.equal(
        healthInfoLog,
        undefined,
        "/api/health must not produce an info-level log line",
      );
    } finally {
      console.log = origLog;
      console.error = origError;
      db.close();
    }
  });
});
