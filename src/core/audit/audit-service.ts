import { insertAuditLog } from "../../storage/repositories/audit-repository.js";
import {
  countAuditLogsForOwner,
  listAuditLogsForOwner,
} from "../../storage/repositories/audit-repository.js";
import { newAuditLogId } from "../../storage/ids.js";
import type { Db } from "../../storage/db.js";
import type { AuditLog, AuditOutcome } from "../../storage/schema.js";

/**
 * Audit log service (docs/design/security-and-observability.md §4).
 *
 * Every auditable action writes exactly one `audit_logs` row. The writer here
 * is a single synchronous statement, so a caller can compose it *inside the
 * same `db.transaction`* as the state change it records — the audit trail then
 * cannot diverge from reality (§4). Failures are audited too, with
 * `outcome: "failure"` and an error code in `detail`.
 */

/** The auditable actions (§4). A closed set keeps the trail queryable. */
export const AUDIT_ACTIONS = [
  "run.created",
  "agent.started",
  "run.cancelled",
  "deployment.created",
  "deployment.finished",
  "runtime.destroyed",
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/** Target resource kinds referenced by an audit entry. */
export type AuditTargetType = "run" | "deployment";

export interface RecordAuditInput {
  ownerId: string;
  /** Who performed the action; the owner id in v1 (no real auth, §1). */
  actor: string;
  action: AuditAction;
  targetType: AuditTargetType;
  targetId: string;
  outcome: AuditOutcome;
  /** Optional structured context (e.g. `{ errorCode }` on failure). */
  detail?: Record<string, unknown>;
  /** Timestamp; defaults to now. Injectable for deterministic tests. */
  now?: Date;
}

/**
 * Write one audit entry. Synchronous so it can run inside a caller's
 * transaction alongside the recorded state change (§4). Returns the row.
 */
export function recordAudit(db: Db, input: RecordAuditInput): AuditLog {
  return insertAuditLog(db, {
    id: newAuditLogId(),
    ownerId: input.ownerId,
    actor: input.actor,
    action: input.action,
    targetType: input.targetType,
    targetId: input.targetId,
    outcome: input.outcome,
    detailJson: input.detail ?? null,
    createdAt: input.now ?? new Date(),
  });
}

/** List an owner's audit entries, newest first (backs `GET /audit-logs`, §4). */
export function listAuditLogs(
  db: Db,
  ownerId: string,
  opts: { limit: number; offset?: number },
): AuditLog[] {
  return listAuditLogsForOwner(db, ownerId, opts);
}

/** Total count of an owner's audit entries, for the pagination envelope. */
export function countAuditLogs(db: Db, ownerId: string): number {
  return countAuditLogsForOwner(db, ownerId);
}
