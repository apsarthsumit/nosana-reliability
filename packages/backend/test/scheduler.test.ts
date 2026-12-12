import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openDb, recordCanaryRun } from "../src/db/index.js";
import { type CanaryResult } from "../src/nosana/canary.js";
import { NosanaApiError } from "../src/nosana/client.js";
import type { NosanaMarket } from "../src/nosana/types.js";
import { createScheduler } from "../src/scheduler/canary-scheduler.js";
import { getHostScore } from "../src/scoring/engine.js";

function makeFakeMarket(slug: string, type: string = "PREMIUM"): NosanaMarket {
  return {
    address: `addr-${slug}`,
    slug,
    name: `GPU-${slug}`,
    type,
  };
}

function makeFakeClient(markets: NosanaMarket[]) {
  return {
    listMarkets: async () => markets,
    submitJob: async () => ({ id: "dep-1", name: "canary", market: "m1", status: "QUEUED" }),
    listDeploymentJobs: async () => [],
    getJob: async () => ({ address: "j1", node: "node-1", market: "m1", state: 2 }),
    stopDeployment: async () => {},
  };
}

const baseConfig = {
  canaryIntervalMinutes: 10,
  maxCanariesPerHour: 20,
  canaryDeadlineSeconds: 90,
  canaryImage: "alpine:3.20",
  canaryMarkets: [],
};

describe("canary scheduler", () => {
  it("respects hourly rate limit using pre-inserted canary_runs", async () => {
    const db = openDb(":memory:");
    const nowMs = 1_700_000_000_000;
    const config = { ...baseConfig, maxCanariesPerHour: 3 };

    for (let i = 0; i < 3; i++) {
      recordCanaryRun(db, {
        hostId: `host-${i}`,
        market: "m1",
        gpuType: "GPU",
        status: "success",
        durationMs: 100,
        error: null,
        jobId: `job-${i}`,
        createdAt: nowMs - 1000,
      });
    }

    const client = makeFakeClient([makeFakeMarket("m1")]);
    const scheduler = createScheduler({
      client,
      db,
      config,
      now: () => nowMs,
      runCanaryFn: async () => {
        throw new Error("should not run");
      },
    });

    const res = await scheduler.tick();
    assert.equal(res.skippedReason, "rate-limit");
    assert.equal(res.attempted, 0);
  });

  it("uses only PREMIUM markets by default", async () => {
    const db = openDb(":memory:");
    const markets = [
      makeFakeMarket("prem1", "PREMIUM"),
      makeFakeMarket("std1", "STANDARD"),
    ];
    const client = makeFakeClient(markets);
    const probed: string[] = [];

    const scheduler = createScheduler({
      client,
      db,
      config: baseConfig,
      runCanaryFn: async (_deps, market) => {
        probed.push(market.slug);
        return {
          status: "success",
          hostId: "node-1",
          market: market.address,
          gpuType: market.name,
          durationMs: 100,
          error: null,
          jobId: "j1",
          deploymentId: "d1",
        };
      },
    });

    const res = await scheduler.tick();
    assert.equal(res.attempted, 1);
    assert.deepEqual(probed, ["prem1"]);
  });

  it("honors canaryMarkets filter", async () => {
    const db = openDb(":memory:");
    const markets = [
      makeFakeMarket("m1", "PREMIUM"),
      makeFakeMarket("m2", "STANDARD"),
      makeFakeMarket("m3", "PREMIUM"),
    ];
    const client = makeFakeClient(markets);
    const probed: string[] = [];

    const config = { ...baseConfig, canaryMarkets: ["m2"] };
    const scheduler = createScheduler({
      client,
      db,
      config,
      runCanaryFn: async (_deps, market) => {
        probed.push(market.slug);
        return {
          status: "success",
          hostId: "node-1",
          market: market.address,
          gpuType: market.name,
          durationMs: 100,
          error: null,
          jobId: "j1",
          deploymentId: "d1",
        };
      },
    });

    const res = await scheduler.tick();
    assert.equal(res.attempted, 1);
    assert.deepEqual(probed, ["m2"]);
  });

  it("round-robin cursor rotates across ticks when budget < markets", async () => {
    const db = openDb(":memory:");
    const markets = [
      makeFakeMarket("m1", "PREMIUM"),
      makeFakeMarket("m2", "PREMIUM"),
      makeFakeMarket("m3", "PREMIUM"),
    ];
    const client = makeFakeClient(markets);
    const config = { ...baseConfig, maxCanariesPerHour: 1 };
    const probed: string[] = [];

    const scheduler = createScheduler({
      client,
      db,
      config,
      runCanaryFn: async (_deps, market) => {
        probed.push(market.slug);
        return {
          status: "success",
          hostId: "node-1",
          market: market.address,
          gpuType: market.name,
          durationMs: 100,
          error: null,
          jobId: "j1",
          deploymentId: "d1",
        };
      },
    });

    await scheduler.tick();
    await scheduler.tick();
    await scheduler.tick();
    await scheduler.tick();

    assert.deepEqual(probed, ["m1", "m2", "m3", "m1"]);
  });

  it("counts statuses correctly", async () => {
    const db = openDb(":memory:");
    const markets = [
      makeFakeMarket("m1", "PREMIUM"),
      makeFakeMarket("m2", "PREMIUM"),
      makeFakeMarket("m3", "PREMIUM"),
    ];
    const client = makeFakeClient(markets);
    const statuses: Array<CanaryResult["status"]> = ["success", "failed", "timeout"];
    let idx = 0;

    const scheduler = createScheduler({
      client,
      db,
      config: baseConfig,
      runCanaryFn: async (_deps, market) => {
        const st = statuses[idx++] ?? "success";
        return {
          status: st,
          hostId: "node-1",
          market: market.address,
          gpuType: market.name,
          durationMs: 100,
          error: st === "success" ? null : "some error",
          jobId: "j1",
          deploymentId: "d1",
        };
      },
    });

    const res = await scheduler.tick();
    assert.equal(res.attempted, 3);
    assert.equal(res.succeeded, 1);
    assert.equal(res.failed, 1);
    assert.equal(res.timedOut, 1);
    assert.equal(res.errors, 0);
  });

  it("a thrown error is counted and the loop continues", async () => {
    const db = openDb(":memory:");
    const markets = [
      makeFakeMarket("m1", "PREMIUM"),
      makeFakeMarket("m2", "PREMIUM"),
    ];
    const client = makeFakeClient(markets);
    const probed: string[] = [];

    const scheduler = createScheduler({
      client,
      db,
      config: baseConfig,
      runCanaryFn: async (_deps, market) => {
        probed.push(market.slug);
        if (market.slug === "m1") {
          throw new Error("submission failed");
        }
        return {
          status: "success",
          hostId: "node-1",
          market: market.address,
          gpuType: market.name,
          durationMs: 100,
          error: null,
          jobId: "j1",
          deploymentId: "d1",
        };
      },
    });

    const res = await scheduler.tick();
    assert.equal(res.attempted, 2);
    assert.equal(res.errors, 1);
    assert.equal(res.succeeded, 1);
    assert.deepEqual(probed, ["m1", "m2"]);
  });

  it("a 401 NosanaApiError stops the tick early", async () => {
    const db = openDb(":memory:");
    const markets = [
      makeFakeMarket("m1", "PREMIUM"),
      makeFakeMarket("m2", "PREMIUM"),
    ];
    const client = makeFakeClient(markets);
    const probed: string[] = [];

    const scheduler = createScheduler({
      client,
      db,
      config: baseConfig,
      runCanaryFn: async (_deps, market) => {
        probed.push(market.slug);
        if (market.slug === "m1") {
          throw new NosanaApiError("Unauthorized", 401, "/deployments");
        }
        return {
          status: "success",
          hostId: "node-1",
          market: market.address,
          gpuType: market.name,
          durationMs: 100,
          error: null,
          jobId: "j1",
          deploymentId: "d1",
        };
      },
    });

    const res = await scheduler.tick();
    assert.equal(res.attempted, 1);
    assert.equal(res.errors, 1);
    assert.deepEqual(probed, ["m1"]);
  });

  it("overlapping tick returns 'already-running'", async () => {
    const db = openDb(":memory:");
    const markets = [makeFakeMarket("m1", "PREMIUM")];
    const client = makeFakeClient(markets);

    let resolveCanary!: (value: CanaryResult) => void;
    const canaryPromise = new Promise<CanaryResult>((res) => {
      resolveCanary = res;
    });

    const scheduler = createScheduler({
      client,
      db,
      config: baseConfig,
      runCanaryFn: () => canaryPromise,
    });

    const tick1 = scheduler.tick();
    const tick2Result = await scheduler.tick();

    assert.equal(tick2Result.skippedReason, "already-running");
    assert.equal(tick2Result.attempted, 0);

    resolveCanary({
      status: "success",
      hostId: "node-1",
      market: "m1",
      gpuType: "GPU",
      durationMs: 100,
      error: null,
      jobId: "j1",
      deploymentId: "d1",
    });

    const tick1Result = await tick1;
    assert.equal(tick1Result.attempted, 1);
    assert.equal(tick1Result.succeeded, 1);
  });

  it("host_scores rows exist after a tick that recorded runs", async () => {
    const db = openDb(":memory:");
    const markets = [makeFakeMarket("m1", "PREMIUM")];
    const client = makeFakeClient(markets);

    const scheduler = createScheduler({
      client,
      db,
      config: baseConfig,
      runCanaryFn: async (deps, market) => {
        recordCanaryRun(deps.db, {
          hostId: "host-99",
          market: market.address,
          gpuType: market.name,
          status: "success",
          durationMs: 200,
          error: null,
          jobId: "j-99",
        });
        return {
          status: "success",
          hostId: "host-99",
          market: market.address,
          gpuType: market.name,
          durationMs: 200,
          error: null,
          jobId: "j-99",
          deploymentId: "d-99",
        };
      },
    });

    await scheduler.tick();

    const hostScore = getHostScore(db, "host-99");
    assert.ok(hostScore !== undefined);
    assert.equal(hostScore.host_id, "host-99");
  });

  it("start()/stop() is idempotent", () => {
    const db = openDb(":memory:");
    const client = makeFakeClient([]);
    const scheduler = createScheduler({
      client,
      db,
      config: baseConfig,
    });

    scheduler.start();
    scheduler.start();
    scheduler.stop();
    scheduler.stop();
  });
});
