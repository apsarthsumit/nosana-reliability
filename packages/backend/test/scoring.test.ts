import test from "node:test";
import assert from "node:assert/strict";
import { openDb, recordCanaryRun } from "../src/db/index.js";
import { computeReliabilityScore, updateAllHostScores, getHostScore } from "../src/scoring/engine.js";

test("perfect fast host scores high", () => {
  const db = openDb(":memory:");
  const now = 10_000_000;
  const deadlineMs = 10_000;

  for (let i = 0; i < 10; i++) {
    recordCanaryRun(db, {
      hostId: "h-fast",
      market: "us-east",
      gpuType: "A100",
      status: "success",
      durationMs: 100,
      error: null,
      jobId: `job-${i}`,
      createdAt: now - i * 1000,
    });
  }

  const updatedCount = updateAllHostScores(db, now, deadlineMs);
  assert.equal(updatedCount, 1);

  const score = getHostScore(db, "h-fast");
  assert.ok(score);
  assert.equal(score.success_rate_24h, 1.0);
  assert.equal(score.success_rate_7d, 1.0);
  assert.equal(score.avg_duration_ms, 100);
  assert.ok(score.reliability_score > 85, `expected high score, got ${score.reliability_score}`);
});

test("failing host scores low", () => {
  const db = openDb(":memory:");
  const now = 10_000_000;
  const deadlineMs = 10_000;

  for (let i = 0; i < 10; i++) {
    recordCanaryRun(db, {
      hostId: "h-fail",
      market: "us-east",
      gpuType: "A100",
      status: "failed",
      durationMs: 500,
      error: "OOM",
      jobId: `job-${i}`,
      createdAt: now - i * 1000,
    });
  }

  updateAllHostScores(db, now, deadlineMs);
  const score = getHostScore(db, "h-fail");

  assert.ok(score);
  assert.equal(score.success_rate_24h, 0.0);
  assert.equal(score.success_rate_7d, 0.0);
  assert.equal(score.avg_duration_ms, null);
  assert.ok(score.reliability_score < 20, `expected low score, got ${score.reliability_score}`);
});

test("timeouts count as failures", () => {
  const db = openDb(":memory:");
  const now = 10_000_000;
  const deadlineMs = 10_000;

  for (let i = 0; i < 5; i++) {
    recordCanaryRun(db, {
      hostId: "h-timeout",
      market: "us-east",
      gpuType: "A100",
      status: "timeout",
      durationMs: 10_000,
      error: "Timeout",
      jobId: `job-${i}`,
      createdAt: now - i * 1000,
    });
  }

  updateAllHostScores(db, now, deadlineMs);
  const score = getHostScore(db, "h-timeout");

  assert.ok(score);
  assert.equal(score.success_rate_24h, 0.0);
  assert.equal(score.success_rate_7d, 0.0);
  assert.equal(score.avg_duration_ms, null);
  assert.ok(score.reliability_score < 20);
});

test("null data redistributes weights", () => {
  const scoreAllNull = computeReliabilityScore({
    successRate24h: null,
    successRate7d: null,
    avgDurationMs: null,
    runs24h: 0,
    runs7d: 0,
    deadlineMs: 10_000,
  });
  assert.equal(scoreAllNull, 0);

  // Missing 24h data redistributes 50% weight over 7d (30%) and speed (20%)
  const scoreWith7dAndSpeed = computeReliabilityScore({
    successRate24h: null,
    successRate7d: 1.0,
    avgDurationMs: 1000,
    runs24h: 0,
    runs7d: 10,
    deadlineMs: 10_000,
  });

  const smoothed7d = (10 + 1.5) / 13; // ~0.8846
  const speed = 1.0;
  const expected = ((smoothed7d * 0.3 + speed * 0.2) / 0.5) * 100;
  assert.equal(Math.round(scoreWith7dAndSpeed * 1000), Math.round(expected * 1000));
});

test("a host with 1 success scores lower than a host with 20 successes (smoothing)", () => {
  const db = openDb(":memory:");
  const now = 10_000_000;
  const deadlineMs = 10_000;

  recordCanaryRun(db, {
    hostId: "h-one",
    market: "us-east",
    gpuType: "A100",
    status: "success",
    durationMs: 100,
    error: null,
    jobId: "job-1",
    createdAt: now - 1000,
  });

  for (let i = 0; i < 20; i++) {
    recordCanaryRun(db, {
      hostId: "h-many",
      market: "us-east",
      gpuType: "A100",
      status: "success",
      durationMs: 100,
      error: null,
      jobId: `job-${i}`,
      createdAt: now - i * 1000,
    });
  }

  updateAllHostScores(db, now, deadlineMs);
  const scoreOne = getHostScore(db, "h-one")!;
  const scoreMany = getHostScore(db, "h-many")!;

  assert.ok(scoreOne.reliability_score < scoreMany.reliability_score);
});

test("runs older than 7 days are ignored", () => {
  const db = openDb(":memory:");
  const now = 10_000_000;
  const eightDaysAgo = now - 8 * 24 * 60 * 60 * 1000;

  recordCanaryRun(db, {
    hostId: "h-old",
    market: "us-east",
    gpuType: "A100",
    status: "success",
    durationMs: 100,
    error: null,
    jobId: "job-old",
    createdAt: eightDaysAgo,
  });

  const count = updateAllHostScores(db, now, 10_000);
  assert.equal(count, 0);
  assert.equal(getHostScore(db, "h-old"), undefined);
});

test("host_id NULL runs ignored", () => {
  const db = openDb(":memory:");
  const now = 10_000_000;

  recordCanaryRun(db, {
    hostId: null,
    market: "us-east",
    gpuType: "A100",
    status: "success",
    durationMs: 100,
    error: null,
    jobId: "job-null",
    createdAt: now - 1000,
  });

  const count = updateAllHostScores(db, now, 10_000);
  assert.equal(count, 0);
});

test("updateAllHostScores is idempotent and returns correct count", () => {
  const db = openDb(":memory:");
  const now = 10_000_000;
  const deadlineMs = 10_000;

  recordCanaryRun(db, {
    hostId: "h1",
    market: "us-east",
    gpuType: "A100",
    status: "success",
    durationMs: 100,
    error: null,
    jobId: "j1",
    createdAt: now - 1000,
  });

  recordCanaryRun(db, {
    hostId: "h2",
    market: "us-east",
    gpuType: "A100",
    status: "failed",
    durationMs: 100,
    error: "Err",
    jobId: "j2",
    createdAt: now - 1000,
  });

  const count1 = updateAllHostScores(db, now, deadlineMs);
  assert.equal(count1, 2);
  const firstScoreH1 = getHostScore(db, "h1")!;

  const count2 = updateAllHostScores(db, now, deadlineMs);
  assert.equal(count2, 2);
  const secondScoreH1 = getHostScore(db, "h1")!;

  assert.equal(firstScoreH1.reliability_score, secondScoreH1.reliability_score);
  assert.equal(firstScoreH1.last_updated, secondScoreH1.last_updated);
});
