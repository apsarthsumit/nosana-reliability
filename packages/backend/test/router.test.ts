import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { openDb, recordCanaryRun } from "../src/db/index.js";
import { updateAllHostScores } from "../src/scoring/engine.js";
import { rankMarkets, routeJob, type RouterClient } from "../src/router/service.js";
import { buildServer } from "../src/api/server.js";
import { NosanaApiError } from "../src/nosana/client.js";
import type { Config } from "../src/config.js";
import type { NosanaMarket, JobDefinition } from "../src/nosana/types.js";

const sampleJobDef: JobDefinition = {
  version: "0.1",
  type: "container",
  ops: [{ type: "container/run", id: "op1", args: { image: "alpine:3.20" } }],
};

const mockMarkets: NosanaMarket[] = [
  { address: "market_addr_1", slug: "market-1", name: "NVIDIA RTX 4090", type: "PREMIUM" },
  { address: "market_addr_2", slug: "market-2", name: "NVIDIA RTX 3090", type: "PREMIUM" },
  { address: "market_addr_3", slug: "market-3", name: "NVIDIA RTX 5090", type: "PREMIUM" },
  { address: "market_addr_4", slug: "market-4", name: "NVIDIA RTX 2080", type: "COMMUNITY" },
];

describe("Router Logic & Service", () => {
  it("rankMarkets ordering: unscored last, preferred first, non-PREMIUM excluded", () => {
    const db = openDb(":memory:");
    const now = Date.now();

    // Host 1 in market 1 has high score
    recordCanaryRun(db, { hostId: "host_1", market: "market_addr_1", gpuType: "NVIDIA RTX 4090", status: "success", durationMs: 1000, error: null, jobId: "j1", createdAt: now - 1000 });
    // Host 2 in market 2 has lower score (failed run)
    recordCanaryRun(db, { hostId: "host_2", market: "market_addr_2", gpuType: "NVIDIA RTX 3090", status: "failed", durationMs: 2000, error: "err", jobId: "j2", createdAt: now - 1000 });

    updateAllHostScores(db, now, 90000);

    // Default ranking without preferred:
    // market_addr_1 (scored high) > market_addr_2 (scored low) > market_addr_3 (unscored).
    // market_addr_4 (COMMUNITY) is excluded.
    const rankedDefault = rankMarkets(db, mockMarkets, undefined, now);
    assert.deepEqual(
      rankedDefault.map((m) => m.address),
      ["market_addr_1", "market_addr_2", "market_addr_3"],
    );

    // Ranking with preferred non-PREMIUM market (market_addr_4):
    // Preferred goes FIRST, then ranked PREMIUM markets.
    const rankedPrefNonPremium = rankMarkets(db, mockMarkets, "market_addr_4", now);
    assert.deepEqual(
      rankedPrefNonPremium.map((m) => m.address),
      ["market_addr_4", "market_addr_1", "market_addr_2", "market_addr_3"],
    );

    // Ranking with preferred unscored PREMIUM market (market_addr_3):
    // market_addr_3 goes FIRST even though unscored.
    const rankedPrefUnscored = rankMarkets(db, mockMarkets, "market_addr_3", now);
    assert.deepEqual(
      rankedPrefUnscored.map((m) => m.address),
      ["market_addr_3", "market_addr_1", "market_addr_2"],
    );

    db.close();
  });

  it("rankMarkets ignores host scores older than 7 days", () => {
    const db = openDb(":memory:");
    const now = Date.now();
    recordCanaryRun(db, {
      hostId: "host_old",
      market: "market_addr_1",
      gpuType: "NVIDIA RTX 4090",
      status: "success",
      durationMs: 1000,
      error: null,
      jobId: "j-old",
      createdAt: now - 8 * 24 * 60 * 60 * 1000,
    });
    updateAllHostScores(db, now - 8 * 24 * 60 * 60 * 1000, 90000);
    // Score exists but last_updated is stale relative to ranking clock.
    db.prepare(`UPDATE host_scores SET last_updated = ?`).run(now - 8 * 24 * 60 * 60 * 1000);

    const ranked = rankMarkets(db, mockMarkets, undefined, now);
    // Stale score is ignored, so market_addr_1 is treated as unscored and stays in original order with other unscored markets.
    assert.deepEqual(
      ranked.map((m) => m.address),
      ["market_addr_1", "market_addr_2", "market_addr_3"],
    );
    db.close();
  });

  it("routeJob: first attempt succeeds -> 1 attempt", async () => {
    const db = openDb(":memory:");
    const client: RouterClient = {
      listMarkets: async () => mockMarkets,
      submitJob: async (input) => ({ id: "dep_1", name: input.name, market: input.market, status: "created" }),
      listDeploymentJobs: async (id) => [
        { job: "job_1", deployment: id, market: "market_addr_1", node: "node_1", state: "COMPLETED", time_start: 0 },
      ],
      getJob: async (addr) => ({ address: addr, node: "node_1", market: "market_addr_1", state: 2, jobStatus: "success" }),
      stopDeployment: async () => {},
    };

    const res = await routeJob({ client, db, config: { routerAttemptTimeoutSeconds: 600 } }, { jobDefinition: sampleJobDef });
    assert.equal(res.ok, true);
    assert.equal(res.attempts.length, 1);
    const att0 = res.attempts[0];
    assert.ok(att0);
    assert.equal(att0.market, "market_addr_1");
    assert.equal(att0.status, "success");
    assert.equal(res.final?.status, "success");
    db.close();
  });

  it("routeJob: first fails second succeeds -> 2 distinct attempts", async () => {
    const db = openDb(":memory:");
    let submitCount = 0;
    const stopped: string[] = [];

    const client: RouterClient = {
      listMarkets: async () => mockMarkets,
      submitJob: async (input) => {
        submitCount++;
        return { id: `dep_${submitCount}`, name: input.name, market: input.market, status: "created" };
      },
      listDeploymentJobs: async (id) => [
        { job: `job_${id}`, deployment: id, market: "m", node: "node_x", state: "COMPLETED", time_start: 0 },
      ],
      getJob: async (addr) => {
        if (addr === "job_dep_1") {
          return { address: addr, node: "node_1", market: "market_addr_1", state: 2, jobStatus: "failed", jobResult: { status: "failed", errors: ["OOM"] } };
        }
        return { address: addr, node: "node_2", market: "market_addr_2", state: 2, jobStatus: "success" };
      },
      stopDeployment: async (id) => {
        stopped.push(id);
      },
    };

    const res = await routeJob({ client, db, config: { routerAttemptTimeoutSeconds: 600 } }, { jobDefinition: sampleJobDef });
    assert.equal(res.ok, true);
    assert.equal(res.attempts.length, 2);
    const att0 = res.attempts[0];
    const att1 = res.attempts[1];
    assert.ok(att0);
    assert.ok(att1);
    assert.equal(att0.status, "failed");
    assert.equal(att0.market, "market_addr_1");
    assert.equal(att1.status, "success");
    assert.equal(att1.market, "market_addr_2");
    assert.notEqual(att0.market, att1.market);
    assert.equal(res.final?.status, "success");
    // Failed attempt must stop the deployment; successful attempt must not.
    assert.deepEqual(stopped, ["dep_1"]);
    db.close();
  });

  it("routeJob: all three fail -> ok false, 3 attempts", async () => {
    const db = openDb(":memory:");
    let submitCount = 0;

    const client: RouterClient = {
      listMarkets: async () => mockMarkets,
      submitJob: async (input) => {
        submitCount++;
        return { id: `dep_${submitCount}`, name: input.name, market: input.market, status: "created" };
      },
      listDeploymentJobs: async (id) => [
        { job: `job_${id}`, deployment: id, market: "m", node: "node_x", state: "COMPLETED", time_start: 0 },
      ],
      getJob: async (addr) => ({
        address: addr,
        node: "node_x",
        market: "m",
        state: 2,
        jobStatus: "failed",
        jobResult: { status: "failed", errors: ["Error"] },
      }),
      stopDeployment: async () => {},
    };

    const res = await routeJob({ client, db, config: { routerAttemptTimeoutSeconds: 600 } }, { jobDefinition: sampleJobDef });
    assert.equal(res.ok, false);
    assert.equal(res.attempts.length, 3);
    assert.equal(res.final?.status, "failed");
    db.close();
  });

  it("routeJob: timeout path calls stopDeployment", async () => {
    const db = openDb(":memory:");
    const stopped: string[] = [];

    let currentTime = 1000;
    const now = () => currentTime;
    const sleep = async (ms: number) => {
      currentTime += ms;
    };

    const client: RouterClient = {
      listMarkets: async () => mockMarkets,
      submitJob: async (input) => ({ id: "dep_timeout", name: input.name, market: input.market, status: "created" }),
      listDeploymentJobs: async (id) => {
        currentTime += 700_000;
        return [
          { job: "job_t", deployment: id, market: "market_addr_1", node: "node_timeout", state: "RUNNING" as any, time_start: 0 },
        ];
      },
      getJob: async (addr) => ({ address: addr, node: "node_timeout", market: "m", state: 1 }),
      stopDeployment: async (id) => {
        stopped.push(id);
      },
    };

    const res = await routeJob(
      { client, db, config: { routerAttemptTimeoutSeconds: 600 }, now, sleep, pollIntervalMs: 100 },
      { jobDefinition: sampleJobDef },
      1,
    );

    assert.equal(res.ok, false);
    assert.equal(res.attempts.length, 1);
    const att0 = res.attempts[0];
    assert.ok(att0);
    assert.equal(att0.status, "timeout");
    assert.equal(stopped.includes("dep_timeout"), true);
    db.close();
  });

  it("routeJob: 402 submit error stops immediately without trying more markets", async () => {
    const db = openDb(":memory:");
    let submitAttempts = 0;

    const client: RouterClient = {
      listMarkets: async () => mockMarkets,
      submitJob: async () => {
        submitAttempts++;
        throw new NosanaApiError("Payment required / insufficient credits", 402, "/deployments/create");
      },
      listDeploymentJobs: async () => [],
      getJob: async (a) => ({ address: a, node: null, market: "m", state: 0 }),
      stopDeployment: async () => {},
    };

    const res = await routeJob({ client, db, config: { routerAttemptTimeoutSeconds: 600 } }, { jobDefinition: sampleJobDef });
    assert.equal(res.ok, false);
    assert.equal(submitAttempts, 1);
    assert.equal(res.attempts.length, 1);
    const att0 = res.attempts[0];
    assert.ok(att0);
    assert.equal(att0.status, "submit-error");
    db.close();
  });

  it("routeJob: handles fewer than 3 markets available", async () => {
    const db = openDb(":memory:");
    const singleMarket: NosanaMarket[] = [
      { address: "single_m", slug: "single", name: "RTX 4090", type: "PREMIUM" },
    ];

    const client: RouterClient = {
      listMarkets: async () => singleMarket,
      submitJob: async (input) => ({ id: "dep_single", name: input.name, market: input.market, status: "created" }),
      listDeploymentJobs: async (id) => [
        { job: "job_single", deployment: id, market: "single_m", node: "node_s", state: "COMPLETED", time_start: 0 },
      ],
      getJob: async (addr) => ({ address: addr, node: "node_s", market: "single_m", state: 2, jobStatus: "failed" }),
      stopDeployment: async () => {},
    };

    const res = await routeJob({ client, db, config: { routerAttemptTimeoutSeconds: 600 } }, { jobDefinition: sampleJobDef });
    assert.equal(res.ok, false);
    assert.equal(res.attempts.length, 1);
    db.close();
  });
});

describe("HTTP POST /api/route endpoint", () => {
  const testConfig: Config = {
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
    routerToken: "correct-router-token",
    routerAttemptTimeoutSeconds: 600,
  };

  it("HTTP: 503 when routerToken is unset", async () => {
    const db = openDb(":memory:");
    const client: any = { listMarkets: async () => mockMarkets };
    const app = buildServer({
      db,
      client,
      config: { ...testConfig, routerToken: undefined },
    });

    const res = await app.inject({
      method: "POST",
      url: "/api/route",
      headers: { authorization: "Bearer correct-router-token" },
      payload: { jobDefinition: sampleJobDef },
    });

    assert.equal(res.statusCode, 503);
    const body = JSON.parse(res.payload);
    assert.equal(body.error, "router disabled: ROUTER_API_TOKEN not set");
    db.close();
  });

  it("HTTP: 401 on wrong or missing token", async () => {
    const db = openDb(":memory:");
    const client: any = { listMarkets: async () => mockMarkets };
    const app = buildServer({ db, client, config: testConfig });

    const resMissing = await app.inject({
      method: "POST",
      url: "/api/route",
      payload: { jobDefinition: sampleJobDef },
    });
    assert.equal(resMissing.statusCode, 401);

    const resWrong = await app.inject({
      method: "POST",
      url: "/api/route",
      headers: { authorization: "Bearer invalid-token" },
      payload: { jobDefinition: sampleJobDef },
    });
    assert.equal(resWrong.statusCode, 401);

    db.close();
  });

  it("HTTP: 400 on bad body", async () => {
    const db = openDb(":memory:");
    const client: any = { listMarkets: async () => mockMarkets };
    const app = buildServer({ db, client, config: testConfig });

    const resBadOps = await app.inject({
      method: "POST",
      url: "/api/route",
      headers: { authorization: "Bearer correct-router-token" },
      payload: { jobDefinition: { version: "0.1", type: "container", ops: [] } },
    });
    assert.equal(resBadOps.statusCode, 400);

    const resBadTimeout = await app.inject({
      method: "POST",
      url: "/api/route",
      headers: { authorization: "Bearer correct-router-token" },
      payload: { jobDefinition: sampleJobDef, timeoutMinutes: 200 },
    });
    assert.equal(resBadTimeout.statusCode, 400);

    const resNoImage = await app.inject({
      method: "POST",
      url: "/api/route",
      headers: { authorization: "Bearer correct-router-token" },
      payload: {
        jobDefinition: {
          version: "0.1",
          type: "container",
          ops: [{ type: "container/run", id: "op1", args: {} }],
        },
      },
    });
    assert.equal(resNoImage.statusCode, 400);

    db.close();
  });

  it("HTTP: 429 when a route is already in flight", async () => {
    const db = openDb(":memory:");
    let release!: () => void;
    const hung = new Promise<void>((r) => {
      release = r;
    });
    const client: any = {
      listMarkets: async () => mockMarkets,
      submitJob: async (input: any) => {
        await hung;
        return { id: "dep_busy", name: input.name, market: input.market, status: "created" };
      },
      listDeploymentJobs: async (id: string) => [
        { job: "job_busy", deployment: id, market: "market_addr_1", node: "node_1", state: "COMPLETED", time_start: 0 },
      ],
      getJob: async (addr: string) => ({ address: addr, node: "node_1", market: "market_addr_1", state: 2, jobStatus: "success" }),
      stopDeployment: async () => {},
    };

    const app = buildServer({ db, client, config: testConfig });
    const first = app.inject({
      method: "POST",
      url: "/api/route",
      headers: { authorization: "Bearer correct-router-token" },
      payload: { jobDefinition: sampleJobDef },
    });

    await new Promise((r) => setTimeout(r, 20));
    const second = await app.inject({
      method: "POST",
      url: "/api/route",
      headers: { authorization: "Bearer correct-router-token" },
      payload: { jobDefinition: sampleJobDef },
    });
    assert.equal(second.statusCode, 429);

    release();
    const firstRes = await first;
    assert.equal(firstRes.statusCode, 200);
    db.close();
  });

  it("HTTP: 200 success via app.inject with fakes", async () => {
    const db = openDb(":memory:");
    const client: any = {
      listMarkets: async () => mockMarkets,
      submitJob: async (input: any) => ({ id: "dep_http_ok", name: input.name, market: input.market, status: "created" }),
      listDeploymentJobs: async (id: string) => [
        { job: "job_http", deployment: id, market: "market_addr_1", node: "node_1", state: "COMPLETED", time_start: 0 },
      ],
      getJob: async (addr: string) => ({ address: addr, node: "node_1", market: "market_addr_1", state: 2, jobStatus: "success" }),
      stopDeployment: async () => {},
    };

    const app = buildServer({ db, client, config: testConfig });

    const res = await app.inject({
      method: "POST",
      url: "/api/route",
      headers: { authorization: "Bearer correct-router-token" },
      payload: { jobDefinition: sampleJobDef },
    });

    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.payload);
    assert.equal(body.ok, true);
    assert.equal(body.attempts.length, 1);
    assert.equal(body.final?.status, "success");

    db.close();
  });

  it("HTTP: 502 when all attempts fail", async () => {
    const db = openDb(":memory:");
    const client: any = {
      listMarkets: async () => mockMarkets,
      submitJob: async (input: any) => ({ id: "dep_http_fail", name: input.name, market: input.market, status: "created" }),
      listDeploymentJobs: async (id: string) => [
        { job: "job_fail", deployment: id, market: "m", node: "n", state: "COMPLETED", time_start: 0 },
      ],
      getJob: async (addr: string) => ({
        address: addr,
        node: "n",
        market: "m",
        state: 2,
        jobStatus: "failed",
        jobResult: { status: "failed", errors: ["Execution Error"] },
      }),
      stopDeployment: async () => {},
    };

    const app = buildServer({ db, client, config: testConfig });

    const res = await app.inject({
      method: "POST",
      url: "/api/route",
      headers: { authorization: "Bearer correct-router-token" },
      payload: { jobDefinition: sampleJobDef },
    });

    assert.equal(res.statusCode, 502);
    const body = JSON.parse(res.payload);
    assert.equal(body.ok, false);
    assert.equal(body.attempts.length, 3);
    assert.equal(body.final?.status, "failed");

    db.close();
  });

  it("Response never contains the token or secret API keys", async () => {
    const db = openDb(":memory:");
    const client: any = {
      listMarkets: async () => mockMarkets,
      submitJob: async (input: any) => ({ id: "dep_secret", name: input.name, market: input.market, status: "created" }),
      listDeploymentJobs: async (id: string) => [
        { job: "job_sec", deployment: id, market: "m", node: "n", state: "COMPLETED", time_start: 0 },
      ],
      getJob: async (addr: string) => ({ address: addr, node: "n", market: "m", state: 2, jobStatus: "success" }),
      stopDeployment: async () => {},
    };

    const app = buildServer({ db, client, config: testConfig });

    const res = await app.inject({
      method: "POST",
      url: "/api/route",
      headers: { authorization: "Bearer correct-router-token" },
      payload: { jobDefinition: sampleJobDef },
    });

    assert.equal(res.payload.includes("correct-router-token"), false);
    assert.equal(res.payload.includes("test-key"), false);

    db.close();
  });
});
