import { and, desc, eq } from "drizzle-orm";
import type { Db } from "../db.js";
import { deployments } from "../schema.js";
import type { Deployment, DeploymentStatus, NewDeployment } from "../schema.js";

/**
 * Data access for `deployments` (docs/design/data-model.md §3.4).
 *
 * The deployment id is the unguessable capability credential (§5): the preview
 * URL is reachable by id alone, so `getDeploymentById` (no tenant predicate)
 * backs the public preview route, while owner-scoped reads back the tenant API.
 */

/** Insert a new deployment record (typically in `pending`). */
export function insertDeployment(
  db: Db,
  deployment: NewDeployment,
): Deployment {
  return db.insert(deployments).values(deployment).returning().get();
}

/** Fetch a deployment by id, scoped to its owner (tenant API). */
export function getDeploymentForOwner(
  db: Db,
  ownerId: string,
  id: string,
): Deployment | undefined {
  return db
    .select()
    .from(deployments)
    .where(and(eq(deployments.id, id), eq(deployments.ownerId, ownerId)))
    .get();
}

/**
 * Fetch a deployment by id alone (public preview route). The id itself is the
 * capability — no tenant predicate, by design (§5).
 */
export function getDeploymentById(db: Db, id: string): Deployment | undefined {
  return db.select().from(deployments).where(eq(deployments.id, id)).get();
}

/** List an owner's deployments for a run, newest first. */
export function listDeploymentsForRun(
  db: Db,
  ownerId: string,
  runId: string,
): Deployment[] {
  return db
    .select()
    .from(deployments)
    .where(and(eq(deployments.ownerId, ownerId), eq(deployments.runId, runId)))
    .orderBy(desc(deployments.createdAt))
    .all();
}

/**
 * Compare-and-set status transition for a deployment. Updates only if still in
 * `from`; returns the updated row or `undefined` on a lost race.
 */
export function updateDeploymentStatus(
  db: Db,
  id: string,
  from: DeploymentStatus,
  to: DeploymentStatus,
  patch: Partial<
    Pick<
      Deployment,
      "url" | "errorCode" | "errorMessage" | "finishedAt" | "logsJson"
    >
  > = {},
): Deployment | undefined {
  return db
    .update(deployments)
    .set({ status: to, ...patch })
    .where(and(eq(deployments.id, id), eq(deployments.status, from)))
    .returning()
    .get();
}

/**
 * Replace a deployment's log lines. Called per adapter log line while the
 * deploy is in flight (deploy logs are small — a handful of progress lines),
 * so a polling client sees diagnostics before the terminal transition.
 */
export function setDeploymentLogs(db: Db, id: string, lines: string[]): void {
  db.update(deployments)
    .set({ logsJson: lines })
    .where(eq(deployments.id, id))
    .run();
}
