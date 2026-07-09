import Fastify, { type FastifyInstance } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { errorHandler } from "./error-handler.js";
import { auditRoutes } from "./routes/audit.js";
import { deploymentsRoutes } from "./routes/deployments.js";
import { healthRoutes } from "./routes/health.js";
import { metaRoutes } from "./routes/meta.js";
import { previewRoutes } from "./routes/preview.js";
import { providersRoutes } from "./routes/providers.js";
import { runsRoutes } from "./routes/runs.js";
import { uiRoutes } from "./routes/ui.js";
import { tenancyHook } from "./tenancy.js";
import type { ApiDeps } from "./context.js";

/**
 * Build the Fastify application (docs/design/api-design.md).
 *
 * Wiring:
 *  - Zod type-provider compilers validate every bound request schema and
 *    serialize responses against their schema.
 *  - A single global error handler maps `AppError`s (and Zod validation
 *    failures) to the structured envelope.
 *  - Owner-scoped routes are registered inside a plugin scope that runs the
 *    tenancy hook; public routes (`/preview/*`, `/healthz`) are registered
 *    outside it, so they need no `X-Owner-Id`.
 */
export interface BuildAppOptions {
  /** Disable request logging (tests). Defaults to enabled. */
  logger?: boolean;
}

export function buildApp(
  deps: ApiDeps,
  options: BuildAppOptions = {},
): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? true,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(errorHandler);

  // Public routes — no tenancy.
  app.register(healthRoutes);
  app.register(previewRoutes(deps));
  app.register(uiRoutes());

  // Owner-scoped routes — tenancy hook applies to this encapsulated scope only.
  app.register(async (tenant) => {
    tenant.addHook("onRequest", tenancyHook);
    await tenant.register(runsRoutes(deps));
    await tenant.register(deploymentsRoutes(deps));
    await tenant.register(providersRoutes(deps));
    await tenant.register(auditRoutes(deps));
    await tenant.register(metaRoutes(deps));
  });

  return app;
}
