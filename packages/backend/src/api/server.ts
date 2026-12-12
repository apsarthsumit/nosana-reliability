import Fastify, { type FastifyInstance } from "fastify";
import type { ServerDeps } from "./queries.js";
import { registerHostRoutes } from "./routes/hosts.js";
import { registerMarketRoutes } from "./routes/markets.js";
import { registerRouteRoutes } from "./routes/route.js";
import { log } from "../log.js";

export function buildServer(deps: ServerDeps): FastifyInstance {
  const app = Fastify();

  app.addHook("onRequest", async (req, reply) => {
    reply.header("access-control-allow-origin", "*");
    reply.header("access-control-allow-methods", "GET, POST, OPTIONS");
    reply.header("access-control-allow-headers", "content-type, authorization");
    if (req.method === "OPTIONS") {
      return reply.status(204).send();
    }
  });

  app.addHook("onResponse", async (req, reply) => {
    const rawUrl = req.url ?? "";
    const urlPath = rawUrl.split("?")[0] ?? rawUrl;
    if (!urlPath.startsWith("/api")) return;

    const durationMs = Math.round(reply.elapsedTime);
    const fields = {
      method: req.method,
      url: urlPath,
      statusCode: reply.statusCode,
      durationMs,
    };

    if (urlPath === "/api/health") {
      log.debug("request completed", fields);
    } else {
      log.info("request completed", fields);
    }
  });

  app.get("/api/health", async () => ({
    ok: true,
    canariesEnabled: Boolean(deps.config.nosanaApiKey),
    routerEnabled: Boolean(deps.config.routerToken && deps.config.nosanaApiKey),
  }));

  registerHostRoutes(app, deps);
  registerMarketRoutes(app, deps);
  registerRouteRoutes(app, deps);

  return app;
}
