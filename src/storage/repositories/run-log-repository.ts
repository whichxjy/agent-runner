import { and, asc, eq, gt, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { runLogs } from "../schema.js";
import type { LogStream, RunLog } from "../schema.js";

/**
 * Data access for `run_logs` (docs/design/data-model.md §3.2).
 *
 * `seq` is monotonic per run and doubles as the `?after=` polling cursor. The
 * log pipeline (Phase 2) owns redaction and the byte cap; this repository only
 * persists and reads chunks. Logs are queried by `run_id`, which is validated
 * against the caller's tenant at the service layer before reaching here.
 */

export interface AppendLogInput {
  runId: string;
  seq: number;
  timestamp: Date;
  stream: LogStream;
  content: string;
}

/** Append a single log chunk at an already-allocated `seq`. */
export function appendLog(db: Db, input: AppendLogInput): void {
  db.insert(runLogs).values(input).run();
}

/**
 * The highest `seq` written for a run, or -1 if none. Used to resume `seq`
 * allocation after a restart (§8: recompute on demand rather than persist a
 * counter).
 */
export function maxSeq(db: Db, runId: string): number {
  const row = db
    .select({ max: sql<number | null>`max(${runLogs.seq})` })
    .from(runLogs)
    .where(eq(runLogs.runId, runId))
    .get();
  return row?.max ?? -1;
}

/** Total stored log bytes for a run (recomputed for the volume cap, §3.2). */
export function totalLogBytes(db: Db, runId: string): number {
  const row = db
    .select({
      total: sql<number | null>`coalesce(sum(length(${runLogs.content})), 0)`,
    })
    .from(runLogs)
    .where(eq(runLogs.runId, runId))
    .get();
  return row?.total ?? 0;
}

/**
 * Read log chunks for a run in `seq` order. `after` is an exclusive cursor;
 * omit it to read from the start. `limit` caps the page size.
 */
export function queryLogs(
  db: Db,
  runId: string,
  opts: { after?: number; limit: number },
): RunLog[] {
  const cursor =
    opts.after === undefined
      ? eq(runLogs.runId, runId)
      : and(eq(runLogs.runId, runId), gt(runLogs.seq, opts.after));

  return db
    .select()
    .from(runLogs)
    .where(cursor)
    .orderBy(asc(runLogs.seq))
    .limit(opts.limit)
    .all();
}
