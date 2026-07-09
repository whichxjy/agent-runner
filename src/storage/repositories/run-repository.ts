import { and, count, desc, eq, isNotNull, isNull } from "drizzle-orm";
import type { Db } from "../db.js";
import { runs } from "../schema.js";
import type { NewRun, Run, RunStatus } from "../schema.js";

/**
 * Data access for the `runs` aggregate (docs/design/data-model.md §3.1).
 *
 * All tenant-scoped reads take an `ownerId` and always include it in the
 * predicate (§6.1); a cross-tenant lookup returns `undefined`, which the API
 * layer surfaces as a 404. State changes use compare-and-set (§6.6) so a lost
 * race is a no-op rather than a double transition.
 *
 * These functions perform single statements and never open their own
 * transactions — the service layer composes them (e.g. run create + audit) so
 * it owns the transaction boundary.
 */

/** Insert a new run. Throws on idempotency-key unique-index conflict. */
export function insertRun(db: Db, run: NewRun): Run {
  return db.insert(runs).values(run).returning().get();
}

/** Fetch a run by id, scoped to its owner. */
export function getRunForOwner(
  db: Db,
  ownerId: string,
  id: string,
): Run | undefined {
  return db
    .select()
    .from(runs)
    .where(and(eq(runs.id, id), eq(runs.ownerId, ownerId)))
    .get();
}

/** Fetch a run by id without a tenant predicate (worker/internal use only). */
export function getRunById(db: Db, id: string): Run | undefined {
  return db.select().from(runs).where(eq(runs.id, id)).get();
}

/** List an owner's runs, newest first. */
export function listRunsForOwner(
  db: Db,
  ownerId: string,
  opts: { limit: number; offset?: number },
): Run[] {
  return db
    .select()
    .from(runs)
    .where(eq(runs.ownerId, ownerId))
    .orderBy(desc(runs.createdAt))
    .limit(opts.limit)
    .offset(opts.offset ?? 0)
    .all();
}

/** Total number of an owner's runs, for pagination `total` (§api-design §1). */
export function countRunsForOwner(db: Db, ownerId: string): number {
  const row = db
    .select({ total: count() })
    .from(runs)
    .where(eq(runs.ownerId, ownerId))
    .get();
  return row?.total ?? 0;
}

/**
 * Find a run by its idempotency key for an owner (used to resolve a unique-index
 * conflict into either "return existing" or a 409, §3.6).
 */
export function getRunByIdempotencyKey(
  db: Db,
  ownerId: string,
  idempotencyKey: string,
): Run | undefined {
  return db
    .select()
    .from(runs)
    .where(
      and(eq(runs.ownerId, ownerId), eq(runs.idempotencyKey, idempotencyKey)),
    )
    .get();
}

/** Runs the worker can pick up or must watch for deadlines. */
export function listRunsByStatus(db: Db, status: RunStatus): Run[] {
  return db.select().from(runs).where(eq(runs.status, status)).all();
}

/**
 * Compare-and-set status transition (§6.6). Updates only if the run is still in
 * `from`. Returns the updated row, or `undefined` if no row matched (someone
 * else already moved it). `patch` carries side fields set by the transition
 * (timestamps, deadline, runtime ref, error).
 */
export function updateRunStatus(
  db: Db,
  id: string,
  from: RunStatus,
  to: RunStatus,
  patch: Partial<
    Pick<
      Run,
      | "startedAt"
      | "finishedAt"
      | "deadlineAt"
      | "runtimeRefJson"
      | "errorCode"
      | "errorMessage"
    >
  > = {},
): Run | undefined {
  return db
    .update(runs)
    .set({ status: to, ...patch })
    .where(and(eq(runs.id, id), eq(runs.status, from)))
    .returning()
    .get();
}

/**
 * Runs that still have a recorded runtime handle, whatever their status. A
 * surviving ref means the runtime was never confirmed destroyed (refs are
 * cleared after a successful destroy), so these are the crash-recovery
 * cleanup candidates.
 */
export function listRunsWithRuntimeRef(db: Db): Run[] {
  return db.select().from(runs).where(isNotNull(runs.runtimeRefJson)).all();
}

/** Persist the provider handle for later cleanup (no status change). */
export function setRuntimeRef(
  db: Db,
  id: string,
  runtimeRefJson: Run["runtimeRefJson"],
): void {
  db.update(runs).set({ runtimeRefJson }).where(eq(runs.id, id)).run();
}

/** Persist the source HEAD captured after clone (base for `changes.patch`). */
export function setBaseSha(db: Db, id: string, baseSha: string): void {
  db.update(runs).set({ baseSha }).where(eq(runs.id, id)).run();
}

/**
 * Mark artifact collection as settled (collected, skipped, or failed — the
 * artifact list is final). Guarded so an already-set timestamp is never
 * overwritten (recovery paths may call this defensively).
 */
export function setArtifactsCollectedAt(db: Db, id: string, at: Date): void {
  db.update(runs)
    .set({ artifactsCollectedAt: at })
    .where(and(eq(runs.id, id), isNull(runs.artifactsCollectedAt)))
    .run();
}
