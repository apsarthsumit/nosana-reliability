import { test } from "node:test";
import assert from "node:assert/strict";
import { countCanariesSince, getHost, openDb, recordCanaryRun, recordCanarySubmission } from "../src/db/index.js";

const base = { market: "mkt1", gpuType: "NVIDIA 5070", error: null, jobId: "job1", durationMs: 1000 };

test("schema creates the three required tables", () => {
  const db = openDb(":memory:");
  const names = (db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as { name: string }[]).map((r) => r.name);
  for (const t of ["hosts", "canary_runs", "host_scores", "canary_submissions"]) assert.ok(names.includes(t), t);
});

test("host counters accumulate across runs", () => {
  const db = openDb(":memory:");
  recordCanaryRun(db, { ...base, hostId: "h1", status: "success", createdAt: 1000 });
  recordCanaryRun(db, { ...base, hostId: "h1", status: "failed", createdAt: 2000 });
  recordCanaryRun(db, { ...base, hostId: "h1", status: "timeout", createdAt: 3000 });
  const h = getHost(db, "h1")!;
  assert.equal(h.total_runs, 3);
  assert.equal(h.successful_runs, 1);
  assert.equal(h.first_seen, 1000);
  assert.equal(h.last_seen, 3000);
});

test("a run with no host is stored but creates no host row", () => {
  const db = openDb(":memory:");
  recordCanaryRun(db, { ...base, hostId: null, status: "timeout", createdAt: 5000 });
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM hosts`).get() as { n: number }).n, 0);
  assert.equal(countCanariesSince(db, 0), 0);
});

test("countCanariesSince only counts submissions inside the window", () => {
  const db = openDb(":memory:");
  recordCanarySubmission(db, { deploymentId: "d1", market: "mkt1", createdAt: 1000 });
  recordCanarySubmission(db, { deploymentId: "d2", market: "mkt1", createdAt: 9000 });
  assert.equal(countCanariesSince(db, 5000), 1);
});
