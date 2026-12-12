import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildServer } from "../src/api/server.js";
import { openDb, recordCanaryRun } from "../src/db/index.js";
import { updateAllHostScores } from "../src/scoring/engine.js";
import type { Config } from "../src/config.js";
import type { NosanaMarket } from "../src/nosana/types.js";

const mockConfig: Config = {
  nosanaApiKey: "test-key",
  nosanaApiUrl: "https://api.nosana.com",
  canaryIntervalMinutes: 10,
  maxCanariesPerHour: 20,
  canaryDeadlineSeconds: 90,
  canaryImage: "alpine:3.20",
  canaryMarkets: [],
  databasePath: ":memory:",
  host: "127.0.0.1",
  port: 3001,
  logLevel: "error",
};

const sampleMarkets: NosanaMarket[] = [
  { address: "market_addr_1", slug: "market-1", name: "NVIDIA RTX 4090", type: "PREMIUM" },
  { address: "market_addr_2", slug: "market-2", name: "NVIDIA RTX 3090", type: "COMMUNITY" },
];

function makeClient(listMarkets: () => Promise<NosanaMarket[]> = async () => sampleMarkets) {
  return {
    listMarkets,
    submitJob: async () => {
      throw new Error("submitJob not used in this test");
    },
    listDeploymentJobs: async () => [],
    getJob: async (address: string) => ({ address, node: null, market: "m", state: 0 }),
    stopDeployment: async () => {},
  };
}

describe("Public API Server", () => {
  it("GET /api/health -> {ok, canariesEnabled, routerEnabled}", async () => {
    const db = openDb(":memory:");
    const client = makeClient();
    const app = buildServer({ db, client, config: mockConfig });

    const res = await app.inject({ method: "GET", url: "/api/health" });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.payload);
    assert.deepEqual(body, {
      ok: true,
      canariesEnabled: true,
      routerEnabled: false,
    });
    db.close();
  });

  it("CORS headers present on GET and 204 on OPTIONS", async () => {
    const db = openDb(":memory:");
    const client = makeClient();
    const app = buildServer({ db, client, config: mockConfig });

    const getRes = await app.inject({ method: "GET", url: "/api/health" });
    assert.equal(getRes.headers["access-control-allow-origin"], "*");

    const optRes = await app.inject({ method: "OPTIONS", url: "/api/health" });
    assert.equal(optRes.statusCode, 204);
    db.close();
  });

  it("GET /api/hosts ordering, filtering, limit and validation", async () => {
    const db = openDb(":memory:");

    const now = Date.now();
    recordCanaryRun(db, { hostId: "host_1", market: "market_addr_1", gpuType: "NVIDIA RTX 4090", status: "success", durationMs: 1000, error: null, jobId: "j1", createdAt: now - 1000 });
    recordCanaryRun(db, { hostId: "host_2", market: "market_addr_1", gpuType: "NVIDIA RTX 3090", status: "failed", durationMs: 2000, error: "err", jobId: "j2", createdAt: now - 1000 });
    recordCanaryRun(db, { hostId: "host_3", market: "market_addr_2", gpuType: "NVIDIA RTX 4090", status: "success", durationMs: 1500, error: null, jobId: "j3", createdAt: now - 1000 });

    updateAllHostScores(db, now, 90000);

    const app = buildServer({ db, client: makeClient(), config: mockConfig });

    const res1 = await app.inject({ method: "GET", url: "/api/hosts" });
    assert.equal(res1.statusCode, 200);
    const body1 = JSON.parse(res1.payload);
    assert.ok(Array.isArray(body1.hosts));
    assert.equal(body1.hosts.length, 3);
    const host1 = body1.hosts.find((h: any) => h.id === "host_1");
    assert.ok(host1);
    assert.equal(typeof host1.reliabilityScore, "number");
    assert.equal(host1.gpuType, "NVIDIA RTX 4090");

    const res2 = await app.inject({ method: "GET", url: "/api/hosts?gpu_type=3090" });
    assert.equal(res2.statusCode, 200);
    const body2 = JSON.parse(res2.payload);
    assert.equal(body2.hosts.length, 1);
    assert.equal(body2.hosts[0].id, "host_2");

    const res3 = await app.inject({ method: "GET", url: "/api/hosts?limit=1" });
    assert.equal(res3.statusCode, 200);
    const body3 = JSON.parse(res3.payload);
    assert.equal(body3.hosts.length, 1);

    const invalidLimit = await app.inject({ method: "GET", url: "/api/hosts?limit=invalid" });
    assert.equal(invalidLimit.statusCode, 400);

    const invalidLimitZero = await app.inject({ method: "GET", url: "/api/hosts?limit=0" });
    assert.equal(invalidLimitZero.statusCode, 400);

    const invalidMinRuns = await app.inject({ method: "GET", url: "/api/hosts?min_runs=-1" });
    assert.equal(invalidMinRuns.statusCode, 400);

    db.close();
  });

  it("GET /api/hosts/:id host detail with recentRuns and 404 for unknown host", async () => {
    const db = openDb(":memory:");

    const now = Date.now();
    recordCanaryRun(db, { hostId: "host_detail_1", market: "market_addr_1", gpuType: "RTX 4090", status: "success", durationMs: 1200, error: null, jobId: "job_1", createdAt: now - 5000 });
    recordCanaryRun(db, { hostId: "host_detail_1", market: "market_addr_1", gpuType: "RTX 4090", status: "failed", durationMs: 3000, error: "timeout", jobId: "job_2", createdAt: now - 1000 });

    updateAllHostScores(db, now, 90000);

    const app = buildServer({ db, client: makeClient(), config: mockConfig });

    const res = await app.inject({ method: "GET", url: "/api/hosts/host_detail_1" });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.payload);
    assert.equal(body.id, "host_detail_1");
    assert.ok(Array.isArray(body.recentRuns));
    assert.equal(body.recentRuns.length, 2);
    assert.equal(body.recentRuns[0].jobId, "job_2");
    assert.equal(body.recentRuns[1].jobId, "job_1");

    const res404 = await app.inject({ method: "GET", url: "/api/hosts/unknown_host" });
    assert.equal(res404.statusCode, 404);
    const body404 = JSON.parse(res404.payload);
    assert.equal(body404.error, "host not found");

    db.close();
  });

  it("GET /api/markets aggregation and caching with stale fallback", async () => {
    const db = openDb(":memory:");
    let failUpstream = false;

    const client = makeClient(async () => {
      if (failUpstream) {
        throw new Error("Upstream API error");
      }
      return sampleMarkets;
    });

    const now = Date.now();
    recordCanaryRun(db, { hostId: "host_m1", market: "market_addr_1", gpuType: "RTX 4090", status: "success", durationMs: 1000, error: null, jobId: "j1", createdAt: now - 1000 });
    recordCanaryRun(db, { hostId: "host_m2", market: "market_addr_1", gpuType: "RTX 4090", status: "failed", durationMs: 2000, error: "err", jobId: "j2", createdAt: now - 5000 });
    updateAllHostScores(db, now, 90000);

    const app = buildServer({ db, client, config: mockConfig });

    const res1 = await app.inject({ method: "GET", url: "/api/markets" });
    assert.equal(res1.statusCode, 200);
    const body1 = JSON.parse(res1.payload);
    assert.equal(body1.markets.length, 2);
    const m1 = body1.markets.find((m: any) => m.address === "market_addr_1");
    assert.equal(m1.runs, 2);
    assert.equal(m1.successRate, 0.5);
    assert.equal(m1.hostCount, 2);
    assert.equal(typeof m1.avgScore, "number");

    failUpstream = true;
    const res2 = await app.inject({ method: "GET", url: "/api/markets" });
    assert.equal(res2.statusCode, 200);
    const body2 = JSON.parse(res2.payload);
    assert.equal(body2.markets.length, 2);

    const failingApp = buildServer({ db, client, config: mockConfig });
    const res502 = await failingApp.inject({ method: "GET", url: "/api/markets" });
    assert.equal(res502.statusCode, 502);
    const body502 = JSON.parse(res502.payload);
    assert.ok(body502.error);

    db.close();
  });

  it("POST /api/route returns HTTP 503 when routerToken is unset", async () => {
    const db = openDb(":memory:");
    const client = makeClient();
    const app = buildServer({ db, client, config: mockConfig });

    const res = await app.inject({ method: "POST", url: "/api/route" });
    assert.equal(res.statusCode, 503);
    const body = JSON.parse(res.payload);
    assert.equal(body.error, "router disabled: ROUTER_API_TOKEN not set");
    db.close();
  });

  it("Response bodies never expose API key or 'nos_'", async () => {
    const db = openDb(":memory:");
    const client = makeClient();
    const app = buildServer({ db, client, config: mockConfig });

    const routes = ["/api/health", "/api/hosts", "/api/markets", "/api/hosts/nonexistent"];
    for (const url of routes) {
      const res = await app.inject({ method: "GET", url });
      assert.equal(res.payload.includes(mockConfig.nosanaApiKey!), false);
      assert.equal(res.payload.includes("nos_"), false);
    }

    const routeRes = await app.inject({ method: "POST", url: "/api/route" });
    assert.equal(routeRes.payload.includes(mockConfig.nosanaApiKey!), false);
    assert.equal(routeRes.payload.includes("nos_"), false);

    db.close();
  });
});
