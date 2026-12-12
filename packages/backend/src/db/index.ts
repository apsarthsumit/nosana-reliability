import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { SCHEMA_SQL } from "./schema.js";

export type Db = Database.Database;

export type CanaryStatus = "success" | "failed" | "timeout";

export interface CanaryRunInput {
  /** Host that ran the job. Null when no host was ever assigned (queue timeout). */
  hostId: string | null;
  market: string;
  gpuType: string | null;
  status: CanaryStatus;
  durationMs: number;
  error: string | null;
  jobId: string | null;
  /** Unix ms. Defaults to now. */
  createdAt?: number;
}

export interface HostRow {
  id: string;
  gpu_type: string | null;
  market: string | null;
  first_seen: number;
  last_seen: number;
  total_runs: number;
  successful_runs: number;
}

export function openDb(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(SCHEMA_SQL);
  // One-time backfill so upgraded DBs still count recent completed canaries
  // toward the hourly budget. After this, submissions are written at create time.
  const subCount = db.prepare(`SELECT COUNT(*) AS n FROM canary_submissions`).get() as { n: number };
  if (subCount.n === 0) {
    db.prepare(
      `INSERT INTO canary_submissions (id, deployment_id, market, created_at)
       SELECT 'legacy-' || id, job_id, market, created_at FROM canary_runs`,
    ).run();
  }
  return db;
}

/** Count a submitted canary toward the hourly spend cap as soon as create succeeds. */
export function recordCanarySubmission(
  db: Db,
  row: { deploymentId: string; market: string; createdAt?: number },
): string {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO canary_submissions (id, deployment_id, market, created_at)
     VALUES (?, ?, ?, ?)`,
  ).run(id, row.deploymentId, row.market, row.createdAt ?? Date.now());
  return id;
}

/**
 * Persist one canary result and fold it into the host's counters in a single
 * transaction. Runs with no host are stored but do not touch any host row:
 * a job that never left the queue says nothing about a specific host.
 */
export function recordCanaryRun(db: Db, run: CanaryRunInput): string {
  const id = randomUUID();
  const now = run.createdAt ?? Date.now();

  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO canary_runs (id, host_id, market, gpu_type, status, duration_ms, error, job_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, run.hostId, run.market, run.gpuType, run.status, run.durationMs, run.error, run.jobId, now);

    if (run.hostId) {
      db.prepare(
        `INSERT INTO hosts (id, gpu_type, market, first_seen, last_seen, total_runs, successful_runs)
         VALUES (?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(id) DO UPDATE SET
           gpu_type = COALESCE(excluded.gpu_type, hosts.gpu_type),
           market = excluded.market,
           last_seen = excluded.last_seen,
           total_runs = hosts.total_runs + 1,
           successful_runs = hosts.successful_runs + excluded.successful_runs`,
      ).run(run.hostId, run.gpuType, run.market, now, now, run.status === "success" ? 1 : 0);
    }
  });
  tx();
  return id;
}

export function getHost(db: Db, id: string): HostRow | undefined {
  return db.prepare(`SELECT * FROM hosts WHERE id = ?`).get(id) as HostRow | undefined;
}

export function countCanariesSince(db: Db, sinceMs: number): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM canary_submissions WHERE created_at >= ?`).get(sinceMs) as { n: number };
  return row.n;
}
