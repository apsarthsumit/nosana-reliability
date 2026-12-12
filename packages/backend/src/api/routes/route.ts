import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { ServerDeps } from "../queries.js";
import { routeJob, type RouteRequest } from "../../router/service.js";

function compareTokens(provided: string, expected: string): boolean {
  const bufA = Buffer.from(provided);
  const bufB = Buffer.from(expected);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function registerRouteRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.post("/api/route", async (req, reply) => {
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

    const body = req.body as Partial<RouteRequest> | undefined;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return reply.status(400).send({ error: "invalid request body" });
    }

    const { jobDefinition, timeoutMinutes, market } = body;

    if (!jobDefinition || typeof jobDefinition !== "object" || Array.isArray(jobDefinition)) {
      return reply.status(400).send({ error: "jobDefinition is required and must be an object" });
    }

    if (typeof jobDefinition.version !== "string" || !jobDefinition.version.trim()) {
      return reply.status(400).send({ error: "jobDefinition.version must be a non-empty string" });
    }

    if (jobDefinition.type !== "container") {
      return reply.status(400).send({ error: "jobDefinition.type must be 'container'" });
    }

    if (!Array.isArray(jobDefinition.ops) || jobDefinition.ops.length === 0) {
      return reply.status(400).send({ error: "jobDefinition.ops must be a non-empty array" });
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
      },
      routeReq,
    );

    if (result.ok) {
      return reply.status(200).send(result);
    } else {
      return reply.status(502).send(result);
    }
  });
}
