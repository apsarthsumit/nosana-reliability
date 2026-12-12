import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, getHost } from "../src/db/index.js";
import {
  buildCanaryJobDefinition,
  CANARY_PLATFORM_TIMEOUT_MINUTES,
  CANARY_PLATFORM_TIMEOUT_SECONDS,
  runCanary,
  type CanaryClient,
} from "../src/nosana/canary.js";
import type { DeploymentJob, NosanaJob, NosanaMarket } from "../src/nosana/types.js";

const market: NosanaMarket = { address: "M".repeat(44), slug: "nvidia-5070", name: "NVIDIA 5070", type: "PREMIUM" };

function setup(opts: { polls: Array<DeploymentJob[]>; job?: NosanaJob; submitError?: Error }) {
  let t = 0;
  let poll = 0;
  const stopped: string[] = [];
  const submittedTimeouts: number[] = [];
  const client: CanaryClient = {
    submitJob: async (input) => {
      if (opts.submitError) throw opts.submitError;
      submittedTimeouts.push(input.timeoutMinutes);
      return { id: "dep1", name: "n", market: market.address, status: "STARTING" };
    },
    listDeploymentJobs: async () => opts.polls[Math.min(poll++, opts.polls.length - 1)]!,
    getJob: async () => opts.job!,
    stopDeployment: async (id: string) => void stopped.push(id),
  };
  const db = openDb(":memory:");
  const deps = {
    client,
    db,
    config: { canaryDeadlineSeconds: 90, canaryImage: "img" },
    now: () => t,
    sleep: async (ms: number) => void (t += ms),
    pollIntervalMs: 10_000,
  };
  return { deps, db, stopped, submittedTimeouts };
}

const dj = (state: DeploymentJob["state"], node: string | null): DeploymentJob => ({
  job: "job1",
  deployment: "dep1",
  market: market.address,
  node,
  state,
  time_start: 0,
});

test("job definition is a single container op that echoes and exits", () => {
  const def = buildCanaryJobDefinition("alpine:3");
  assert.equal(def.ops.length, 1);
  assert.deepEqual(def.ops[0]!.args.cmd, ["sh", "-c", "echo canary-ok"]);
});

test("canary platform timeout meets Nosana's 3000s credit-job minimum", async () => {
  const { deps, submittedTimeouts } = setup({
    polls: [[dj("COMPLETED", "hostA")]],
    job: { address: "job1", node: "hostA", market: market.address, state: 2, jobStatus: "success" },
  });
  await runCanary(deps, market);
  assert.equal(CANARY_PLATFORM_TIMEOUT_SECONDS >= 3000, true);
  assert.deepEqual(submittedTimeouts, [CANARY_PLATFORM_TIMEOUT_MINUTES]);
  assert.equal(submittedTimeouts[0]! * 60 >= 3000, true);
});

test("success is recorded against the host and the deployment is not force-stopped", async () => {
  const { deps, db, stopped } = setup({
    polls: [[], [dj("RUNNING", "hostA")], [dj("COMPLETED", "hostA")]],
    job: { address: "job1", node: "hostA", market: market.address, state: 2, jobStatus: "success" },
  });
  const r = await runCanary(deps, market);
  assert.equal(r.status, "success");
  assert.equal(r.hostId, "hostA");
  assert.equal(r.gpuType, "NVIDIA 5070");
  assert.equal(getHost(db, "hostA")!.successful_runs, 1);
  assert.deepEqual(stopped, []);
});

test("a finished job reporting failure is recorded as failed with its errors", async () => {
  const { deps, db } = setup({
    polls: [[dj("COMPLETED", "hostB")]],
    job: { address: "job1", node: "hostB", market: market.address, state: 2, jobStatus: "failed", jobResult: { errors: ["image pull failed"] } },
  });
  const r = await runCanary(deps, market);
  assert.equal(r.status, "failed");
  assert.match(r.error!, /image pull failed/);
  assert.equal(getHost(db, "hostB")!.total_runs, 1);
  assert.equal(getHost(db, "hostB")!.successful_runs, 0);
});

test("a finished failed canary stops the deployment", async () => {
  const { deps, stopped } = setup({
    polls: [[dj("COMPLETED", "hostB")]],
    job: { address: "job1", node: "hostB", market: market.address, state: 2, jobStatus: "failed", jobResult: { errors: ["image pull failed"] } },
  });
  await runCanary(deps, market);
  assert.deepEqual(stopped, ["dep1"]);
});

test("successful submit is counted toward the hourly budget immediately", async () => {
  const { deps, db } = setup({
    polls: [[dj("COMPLETED", "hostA")]],
    job: { address: "job1", node: "hostA", market: market.address, state: 2, jobStatus: "success" },
  });
  await runCanary(deps, market);
  const n = (db.prepare(`SELECT COUNT(*) AS n FROM canary_submissions`).get() as { n: number }).n;
  assert.equal(n, 1);
});

test("stuck in the queue: timeout with NO host attributed, and the deployment is stopped", async () => {
  const { deps, db, stopped, submittedTimeouts } = setup({ polls: [[dj("QUEUED", null)]] });
  const r = await runCanary(deps, market);
  assert.equal(r.status, "timeout");
  assert.equal(r.hostId, null);
  assert.match(r.error!, /never left the queue/);
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM hosts`).get() as { n: number }).n, 0);
  assert.deepEqual(submittedTimeouts, [CANARY_PLATFORM_TIMEOUT_MINUTES]);
  assert.deepEqual(stopped, ["dep1"]);
});

test("running on a node past the deadline: timeout charged to that node", async () => {
  const { deps, db, stopped } = setup({ polls: [[dj("RUNNING", "hostC")]] });
  const r = await runCanary(deps, market);
  assert.equal(r.status, "timeout");
  assert.equal(r.hostId, "hostC");
  assert.equal(getHost(db, "hostC")!.successful_runs, 0);
  assert.deepEqual(stopped, ["dep1"]);
});

test("submit errors propagate and nothing is recorded", async () => {
  const { deps, db } = setup({ polls: [[]], submitError: new Error("402 no credits") });
  await assert.rejects(() => runCanary(deps, market), /no credits/);
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM canary_runs`).get() as { n: number }).n, 0);
});
