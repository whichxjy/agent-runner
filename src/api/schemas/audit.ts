import { z } from "zod";
import { AUDIT_OUTCOMES } from "../../storage/schema.js";
import { paginatedSchema } from "./common.js";

/**
 * Response schema for `GET /audit-logs` (docs/design/api-design.md §5).
 * The action set is open on the wire (stored as text) so new auditable actions
 * do not require a schema change; `outcome` reuses the persisted tuple.
 */

export const auditLogSchema = z.object({
  id: z.string(),
  action: z.string(),
  targetType: z.string(),
  targetId: z.string(),
  outcome: z.enum(AUDIT_OUTCOMES),
  detail: z.record(z.string(), z.unknown()).nullable(),
  createdAt: z.string(),
});

export const auditListResponseSchema = paginatedSchema(auditLogSchema);
