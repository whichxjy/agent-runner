import { count, desc, eq } from "drizzle-orm";
import type { Db } from "../db.js";
import { auditLogs } from "../schema.js";
import type { AuditLog, NewAuditLog } from "../schema.js";

/**
 * Data access for `audit_logs` (docs/design/data-model.md §3.5).
 *
 * Writes are composed by the audit service inside the same transaction as the
 * state change they record (§6). Listing is owner-scoped and newest-first.
 */

/** Insert a single audit entry. */
export function insertAuditLog(db: Db, entry: NewAuditLog): AuditLog {
  return db.insert(auditLogs).values(entry).returning().get();
}

/** List an owner's audit entries, newest first. */
export function listAuditLogsForOwner(
  db: Db,
  ownerId: string,
  opts: { limit: number; offset?: number },
): AuditLog[] {
  return db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.ownerId, ownerId))
    .orderBy(desc(auditLogs.createdAt))
    .limit(opts.limit)
    .offset(opts.offset ?? 0)
    .all();
}

/** Total number of an owner's audit entries, for pagination `total`. */
export function countAuditLogsForOwner(db: Db, ownerId: string): number {
  const row = db
    .select({ total: count() })
    .from(auditLogs)
    .where(eq(auditLogs.ownerId, ownerId))
    .get();
  return row?.total ?? 0;
}
