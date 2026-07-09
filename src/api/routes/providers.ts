import { testProvider } from "../../core/providers/provider-test-service.js";
import {
  testProviderBodySchema,
  testProviderResponseSchema,
} from "../schemas/providers.js";
import type { ApiDeps } from "../context.js";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";

/**
 * Provider routes (docs/design/api-design.md §6). `POST /providers/test`
 * requires the owner header (the tenancy hook covers this group, giving an
 * audit actor) but is not tenant-scoped. Provider failures surface as typed
 * `PROVIDER_*` errors through the global handler.
 */
export function providersRoutes(deps: ApiDeps): FastifyPluginAsyncZod {
  return (app) => {
    app.post(
      "/providers/test",
      {
        schema: {
          body: testProviderBodySchema,
          response: { 200: testProviderResponseSchema },
        },
      },
      (request) => testProvider(deps.providers, request.body.provider),
    );

    return Promise.resolve();
  };
}
