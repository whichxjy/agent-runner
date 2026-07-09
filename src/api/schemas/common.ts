import { z } from "zod";

/**
 * Shared request/response schema fragments (docs/design/api-design.md §1).
 *
 * Bound per route via the Zod type-provider. The schemas are the authoritative
 * wire contract: request schemas coerce and default query params; response
 * schemas pin exactly what is exposed (drift is rejected at serialization).
 */

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

/**
 * Standard pagination query: `limit` (default 20, max 100) and `offset`
 * (default 0). Values arrive as strings and are coerced to bounded ints.
 */
export const paginationQuerySchema = z.object({
  limit: z.coerce
    .number()
    .int()
    .positive()
    .max(MAX_LIMIT)
    .default(DEFAULT_LIMIT),
  offset: z.coerce.number().int().min(0).default(0),
});

/** The structured error envelope returned on every failure (security §5.1). */
export const errorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});

/** Build a `{ items, limit, offset, total }` response schema for a row type. */
export function paginatedSchema<T extends z.ZodTypeAny>(item: T) {
  return z.object({
    items: z.array(item),
    limit: z.number().int(),
    offset: z.number().int(),
    total: z.number().int(),
  });
}
