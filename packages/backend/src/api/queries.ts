import type { Db } from "../db/index.js";
import type { Config } from "../config.js";
import type { RouterClient } from "../router/service.js";
import type { InflightTracker, RouteGuard } from "../runtime/inflight.js";

/** Client surface required by markets + route handlers. */
export type ApiClient = RouterClient;

export interface ServerDeps {
  db: Db;
  client: ApiClient;
  config: Config;
  inflight?: InflightTracker;
  routeGuard?: RouteGuard;
}

export function parseOptionalInt(
  val: unknown,
  min: number,
  max?: number,
): number | null | "invalid" {
  if (val === undefined || val === null || val === "") return null;
  const str = String(val).trim();
  if (!/^-?\d+$/.test(str)) return "invalid";
  const num = Number(str);
  if (!Number.isInteger(num)) return "invalid";
  if (num < min) return "invalid";
  if (max !== undefined && num > max) return "invalid";
  return num;
}
