import { z } from "zod";

/**
 * Response schema for `GET /meta` (docs/design/api-design.md §4.2).
 * Read-only discovery of what this deployment can run: registered agent
 * templates, enabled runtime providers, enabled deploy targets, and the
 * run defaults clients need to build a create-run request.
 */

export const metaResponseSchema = z.object({
  agentTypes: z.array(z.string()),
  providers: z.array(z.string()),
  deployTargets: z.array(z.string()),
  defaults: z.object({
    timeoutSeconds: z.number().int(),
  }),
});
