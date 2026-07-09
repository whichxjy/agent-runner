import { metaResponseSchema } from "../schemas/meta.js";
import type { ApiDeps } from "../context.js";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";

/**
 * Meta route (docs/design/api-design.md §4.2). `GET /meta` exposes what this
 * deployment can run — registered agent templates, enabled providers and
 * deploy targets (env-gated registries, so e.g. `daytona` only appears when
 * its credentials are configured), and run defaults. Like `/providers/test`
 * it carries no tenant dimension but sits in the tenant scope so the owner
 * header stays uniformly required on the JSON API.
 */
export function metaRoutes(deps: ApiDeps): FastifyPluginAsyncZod {
  return (app) => {
    app.get(
      "/meta",
      { schema: { response: { 200: metaResponseSchema } } },
      () => ({
        agentTypes: Object.keys(deps.templates),
        providers: deps.providers.names(),
        deployTargets: deps.deployRegistry.names(),
        defaults: {
          timeoutSeconds: deps.config.runs.defaultTimeoutSeconds,
        },
      }),
    );

    return Promise.resolve();
  };
}
