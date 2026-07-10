import {
  getDeploymentForOwner,
  insertDeployment,
  listDeploymentsForRun,
} from "../../storage/repositories/deployment-repository.js";
import { getRunForOwner } from "../../storage/repositories/run-repository.js";
import { listArtifactsForRun } from "../../storage/repositories/artifact-repository.js";
import { newDeploymentId } from "../../storage/ids.js";
import { recordAudit } from "../audit/audit-service.js";
import {
  DeploymentNotFoundError,
  InvalidStateError,
  RunNotFoundError,
} from "../errors.js";
import type { Db } from "../../storage/db.js";
import type { Deployment } from "../../storage/schema.js";

/**
 * Resolve the deploy publish root when the caller did not specify one.
 *
 * A deploy publishes a subdirectory of the run's collected artifacts. Defaulting
 * to the whole run directory nests the site under its collected subdir (e.g.
 * `/output/index.html`, so `/` 404s). Instead we derive the root from the files
 * actually collected (the `artifacts` table, not the run's requested paths):
 * when every collected file shares one top-level directory, that directory is
 * the natural site root. When files sit at the run root or span multiple
 * top-level directories, the choice is ambiguous, so publish from the run root.
 */
function resolveDeployPath(
  db: Db,
  explicit: string | null | undefined,
  runId: string,
): string | null {
  if (explicit !== undefined && explicit !== null && explicit !== "") {
    return explicit;
  }
  const artifacts = listArtifactsForRun(db, runId);
  if (artifacts.length === 0) return null;

  const topLevels = new Set<string>();
  for (const { path } of artifacts) {
    const slash = path.indexOf("/");
    // A file directly at the run root has no shared parent → run root.
    if (slash <= 0) return null;
    topLevels.add(path.slice(0, slash));
  }
  if (topLevels.size !== 1) return null;
  const [root] = topLevels;
  return root ?? null;
}

/**
 * Deployment service (docs/design/api-design.md §3, run-lifecycle §8).
 *
 * Publishing reads persisted artifacts — no runtime is involved. Create
 * validates the target run is owned by the caller (`RUN_NOT_FOUND` otherwise,
 * §1) and `succeeded` (`INVALID_STATE` otherwise, §5), persists a `pending`
 * record, and audits `deployment.created` in one transaction. Actually running
 * the deploy (CAS `pending → deploying`, calling the adapter) is the async task
 * wired in a later phase; a caller passes `onCreated` to kick it off.
 *
 * Multiple deployments per run are independent; earlier ones stay valid (§5).
 */

export interface CreateDeploymentInput {
  ownerId: string;
  runId: string;
  deployTarget: string;
  /** Optional subpath within the run's persisted artifacts; default root. */
  artifactPath?: string | null;
}

export interface CreateDeploymentOptions {
  now?: () => Date;
  /** Fired after the `pending` record commits, to start the async deploy. */
  onCreated?: (deployment: Deployment) => void;
}

/**
 * Create a `pending` deployment for a succeeded run. Throws
 * {@link RunNotFoundError} if the run is absent/cross-tenant, or
 * {@link InvalidStateError} if it is not `succeeded` (§5).
 */
export function createDeployment(
  db: Db,
  input: CreateDeploymentInput,
  options: CreateDeploymentOptions = {},
): Deployment {
  const run = getRunForOwner(db, input.ownerId, input.runId);
  if (!run) throw new RunNotFoundError(input.runId);
  if (run.status !== "succeeded") throw new InvalidStateError(run.status);

  const artifactPath = resolveDeployPath(db, input.artifactPath, input.runId);

  const now = options.now?.() ?? new Date();
  const created = db.transaction((tx) => {
    const deployment = insertDeployment(tx, {
      id: newDeploymentId(),
      runId: input.runId,
      ownerId: input.ownerId,
      deployTarget: input.deployTarget,
      artifactPath,
      status: "pending",
      url: null,
      errorCode: null,
      errorMessage: null,
      logsJson: [],
      createdAt: now,
      finishedAt: null,
    });
    recordAudit(tx, {
      ownerId: input.ownerId,
      actor: input.ownerId,
      action: "deployment.created",
      targetType: "deployment",
      targetId: deployment.id,
      outcome: "success",
      now,
    });
    return deployment;
  });

  options.onCreated?.(created);
  return created;
}

/** Fetch one deployment, owner-scoped. Throws `DEPLOYMENT_NOT_FOUND` on miss. */
export function getDeployment(db: Db, ownerId: string, id: string): Deployment {
  const deployment = getDeploymentForOwner(db, ownerId, id);
  if (!deployment) throw new DeploymentNotFoundError(id);
  return deployment;
}

/**
 * List an owner's deployments for a run, newest first. Throws
 * {@link RunNotFoundError} if the run is absent/cross-tenant (§1), so a caller
 * can tell "no deployments yet" apart from "no such run".
 */
export function listDeployments(
  db: Db,
  ownerId: string,
  runId: string,
): Deployment[] {
  if (!getRunForOwner(db, ownerId, runId)) throw new RunNotFoundError(runId);
  return listDeploymentsForRun(db, ownerId, runId);
}
