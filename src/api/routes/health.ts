import type { FastifyPluginAsync } from "fastify";

/**
 * Liveness route (docs/design/api-design.md §1). Public and dependency-free.
 * `/healthz` is the documented path; `/health` is kept as an alias for any
 * existing probes.
 */
export const healthRoutes: FastifyPluginAsync = (app) => {
  const handler = () => ({ status: "ok" });
  app.get("/healthz", handler);
  app.get("/health", handler);
  return Promise.resolve();
};
