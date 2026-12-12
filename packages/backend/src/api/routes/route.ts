import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { ServerDeps } from "../queries.js";
import { routeJob, type RouteRequest } from "../../router/service.js";
import type { JobDefinition } from "../../nosana/types.js";
import { RouteGuard } from "../../runtime/inflight.js";

const MAX_OPS = 8;

function compareTokens(provided: string, expected: string): boolean {
  const bufA = Buffer.from(provided);
  const bufB = Buffer.from(expected);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function validateJobDefinition(jobDefinition: JobDefinition): string | null {
  if (typeof jobDefinition.version !== "string" || !jobDefinition.version.trim()) {
    return "jobDefinition.version must be a non-empty string";
  }
  if (jobDefinition.type !== "container") {
    return "jobDefinition.type must be 'container'";
  }
  if (!Array.isArray(jobDefinition.ops) || jobDefinition.ops.length === 0) {
    return "jobDefinition.ops must be a non-empty array";
  }
  if (jobDefinition.ops.length > MAX_OPS) {
    return `jobDefinition.ops must contain at most ${MAX_OPS} operations`;
  }
  for (const [i, op] of jobDefinition.ops.entries()) {
    if (!op || typeof op !== "object" || Array.isArray(op)) {
      return `jobDefinition.ops[${i}] must be an object`;
    }
    if (typeof op.type !== "string" || !op.type.trim()) {
      return `jobDefinition.ops[${i}].type must be a non-empty string`;
    }
    if (typeof op.id !== "string" || !op.id.trim()) {
      return `jobDefinition.ops[${i}].id must be a non-empty string`;
    }
    if (!op.args || typeof op.args !== "object" || Array.isArray(op.args)) {
      return `jobDefinition.ops[${i}].args must be an object`;
    }
    if (typeof op.args.image !== "string" || !op.args.image.trim()) {
      return `jobDefinition.ops[${i}].args.image must be a non-empty string`;
    }
  }
  return null;
}

export function registerRouteRoutes(app: FastifyInstance, deps: ServerDeps): void {
  const guard = deps.routeGuard ?? new RouteGuard();

  app.post("/api/route", async (req, reply) => {
    if (deps.inflight && !deps.inflight.isAccepting()) {
      return reply.status(503).send({ error: "server is shutting down" });
    }

    if (!deps.config.routerToken) {
      return reply.status(503).send({ error: "router disabled: ROUTER_API_TOKEN not set" });
    }

    if (!deps.config.nosanaApiKey) {
      return reply.status(503).send({ error: "router disabled: NOSANA_API_KEY not set" });
    }

    const authHeader = req.headers.authorization;
    if (!authHeader || typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
      return reply.status(401).send({ error: "unauthorized" });
    }

    const token = authHeader.slice(7).trim();
    if (!compareTokens(token, deps.config.routerToken)) {
      return reply.status(401).send({ error: "unauthorized" });
    }

    const acquired = guard.tryAcquire();
    if (acquired === "busy") {
      return reply.status(429).send({ error: "a routed job is already in progress" });
    }
    if (acquired === "rate") {
      return reply.status(429).send({ error: "router rate limit exceeded" });
    }

    try {
      const body = req.body as Partial<RouteRequest> | undefined;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return reply.status(400).send({ error: "invalid request body" });
      }

      const { jobDefinition, timeoutMinutes, market } = body;

      if (!jobDefinition || typeof jobDefinition !== "object" || Array.isArray(jobDefinition)) {
        return reply.status(400).send({ error: "jobDefinition is required and must be an object" });
      }

      const jobError = validateJobDefinition(jobDefinition);
      if (jobError) {
        return reply.status(400).send({ error: jobError });
      }

      if (timeoutMinutes !== undefined) {
        if (
          typeof timeoutMinutes !== "number" ||
          !Number.isInteger(timeoutMinutes) ||
          timeoutMinutes < 1 ||
          timeoutMinutes > 120
        ) {
          return reply.status(400).send({ error: "timeoutMinutes must be an integer between 1 and 120" });
        }
      }

      if (market !== undefined && typeof market !== "string") {
        return reply.status(400).send({ error: "market must be a string" });
      }

      const routeReq: RouteRequest = {
        jobDefinition,
        ...(timeoutMinutes !== undefined ? { timeoutMinutes } : {}),
        ...(market ? { market } : {}),
      };

      const result = await routeJob(
        {
          client: deps.client,
          db: deps.db,
          config: deps.config,
          inflight: deps.inflight,
        },
        routeReq,
      );

      if (result.ok) {
        return reply.status(200).send(result);
      }
      return reply.status(502).send(result);
    } finally {
      guard.release();
    }
  });
}
