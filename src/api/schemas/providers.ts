import { z } from "zod";

/**
 * Request/response schemas for `POST /providers/test`
 * (docs/design/api-design.md §6).
 */

export const testProviderBodySchema = z.object({
  provider: z.string().min(1),
});

export const testProviderResponseSchema = z.object({
  provider: z.string(),
  ok: z.literal(true),
  latencyMs: z.number(),
});
