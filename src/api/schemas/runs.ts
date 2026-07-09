import { z } from "zod";
import { LOG_STREAMS, RUN_STATUSES } from "../../storage/schema.js";
import { paginatedSchema } from "./common.js";

/**
 * Request/response schemas for the runs routes (docs/design/api-design.md §2).
 *
 * The create body mirrors the external contract (nested `source`, optional
 * fields); the route flattens it into the service's `CreateRunInput`. Enums
 * reuse the `as const` tuples exported by the storage schema so the wire types
 * cannot drift from the persisted ones.
 */

const MAX_TIMEOUT_SECONDS = 86400;

const runStatusSchema = z.enum(RUN_STATUSES);
const logStreamSchema = z.enum(LOG_STREAMS);

// ── Requests ────────────────────────────────────────────────

export const createRunBodySchema = z.object({
  source: z.object({
    repoUrl: z.url(),
    ref: z.string().min(1).optional(),
  }),
  agentType: z.string().min(1),
  prompt: z.string().min(1),
  provider: z.string().min(1),
  env: z.record(z.string(), z.string()).optional(),
  secretRefs: z.array(z.string().min(1)).optional(),
  timeoutSeconds: z.coerce
    .number()
    .int()
    .positive()
    .max(MAX_TIMEOUT_SECONDS)
    .optional(),
  artifactPaths: z.array(z.string().min(1)).optional(),
});

export const createRunHeadersSchema = z.object({
  "idempotency-key": z.string().min(1).optional(),
});

export const runIdParamsSchema = z.object({
  id: z.string().min(1),
});

export const logsQuerySchema = z.object({
  after: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().positive().max(1000).default(500),
});

// ── Responses ───────────────────────────────────────────────

export const runResponseSchema = z.object({
  id: z.string(),
  ownerId: z.string(),
  status: runStatusSchema,
  source: z.object({ repoUrl: z.string(), ref: z.string().nullable() }),
  agentType: z.string(),
  prompt: z.string(),
  provider: z.string(),
  env: z.record(z.string(), z.string()),
  secretRefs: z.array(z.string()),
  timeoutSeconds: z.number().int(),
  artifactPaths: z.array(z.string()).nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  artifactsCollectedAt: z.string().nullable(),
});

export const runSummarySchema = z.object({
  id: z.string(),
  status: runStatusSchema,
  agentType: z.string(),
  provider: z.string(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
});

export const runListResponseSchema = paginatedSchema(runSummarySchema);

export const cancelResponseSchema = z.object({
  id: z.string(),
  status: runStatusSchema,
});

export const logsResponseSchema = z.object({
  runId: z.string(),
  entries: z.array(
    z.object({
      seq: z.number().int(),
      timestamp: z.string(),
      stream: logStreamSchema,
      content: z.string(),
    }),
  ),
  nextAfter: z.number().int(),
  runStatus: runStatusSchema,
});

export const artifactListResponseSchema = z.object({
  runId: z.string(),
  items: z.array(
    z.object({
      path: z.string(),
      size: z.number().int(),
      contentType: z.string(),
    }),
  ),
});

export const artifactPathParamsSchema = z.object({
  id: z.string().min(1),
  "*": z.string().min(1),
});
