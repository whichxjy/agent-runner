import { and, asc, eq } from "drizzle-orm";
import type { Db } from "../db.js";
import { artifacts } from "../schema.js";
import type { Artifact, NewArtifact } from "../schema.js";

/**
 * Data access for `artifacts` metadata (docs/design/data-model.md §3.3).
 *
 * Bytes live on disk (see artifact-store.ts); this table holds path/size/type
 * only. The 100 MB total cap (§3.4) is enforced during collection, before any
 * row here is written. Rows are reached via `run_id`, validated against the
 * caller's tenant at the service layer.
 */

/** Insert artifact metadata. Throws on `(run_id, path)` unique conflict. */
export function insertArtifact(db: Db, artifact: NewArtifact): Artifact {
  return db.insert(artifacts).values(artifact).returning().get();
}

/** Insert many artifact rows in one statement (collection writes them together). */
export function insertArtifacts(db: Db, rows: NewArtifact[]): Artifact[] {
  if (rows.length === 0) return [];
  return db.insert(artifacts).values(rows).returning().all();
}

/** List a run's artifacts by path. */
export function listArtifactsForRun(db: Db, runId: string): Artifact[] {
  return db
    .select()
    .from(artifacts)
    .where(eq(artifacts.runId, runId))
    .orderBy(asc(artifacts.path))
    .all();
}

/** Resolve a single artifact by its relative path within a run. */
export function getArtifactByPath(
  db: Db,
  runId: string,
  path: string,
): Artifact | undefined {
  return db
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.runId, runId), eq(artifacts.path, path)))
    .get();
}
