import { isAbsolute, relative, resolve } from "node:path";
import {
  setDeploymentLogs,
  updateDeploymentStatus,
} from "../../storage/repositories/deployment-repository.js";
import { recordAudit } from "../audit/audit-service.js";
import { AppError, DeployError } from "../errors.js";
import type { DeployAdapter } from "../../adapters/deploy/adapter.js";
import type { DeployRegistry } from "../../adapters/deploy/registry.js";
import type { ArtifactStore } from "../../storage/artifact-store.js";
import type { Redactor } from "../secrets/redactor.js";
import type { Db } from "../../storage/db.js";
import type { Deployment } from "../../storage/schema.js";

/**
 * Async deploy task (docs/design/api-design.md §3, run-lifecycle §8).
 *
 * `createDeployment` only persists the `pending` record and audits it inside a
 * transaction; the actual publish runs out-of-band so `POST /deployments` can
 * return `201 pending` immediately (uniform async, plan resolved decision). This
 * task owns the deployment lifecycle: CAS `pending → deploying`, resolve the
 * source directory from persisted artifacts, call the selected adapter, then CAS
 * `deploying → succeeded|failed`. It never throws — every failure lands on the
 * deployment record (`error_code`/`error_message`), mirroring the run executor.
 *
 * An unknown/disabled target fails the record with `DEPLOY_NOT_CONFIGURED`
 * rather than throwing, since the create call already returned to the client.
 */

export interface DeployExecutorDeps {
  db: Db;
  deployRegistry: DeployRegistry;
  artifactStore: ArtifactStore;
  /**
   * Redacts adapter log lines before they are persisted to `logs_json`, so a
   * deploy CLI/API echoing its credentials (e.g. a Cloudflare token) never
   * lands in the database. Mirrors the run log pipeline's redaction (§2.2);
   * the composition root registers the configured provider/deploy credentials.
   */
  redactor?: Redactor;
  now?: () => Date;
}

/** Adapter log lines kept per deployment; beyond this, lines are dropped. */
const MAX_DEPLOY_LOG_LINES = 1000;

/** Run one `pending` deployment to a terminal state. Never throws. */
export async function executeDeployment(
  deps: DeployExecutorDeps,
  deployment: Deployment,
): Promise<void> {
  const now = deps.now ?? (() => new Date());

  const adapter = deps.deployRegistry.get(deployment.deployTarget);
  if (!adapter) {
    finishDeployment(deps.db, deployment, "pending", {
      finishedAt: now(),
      errorCode: "DEPLOY_NOT_CONFIGURED",
      errorMessage: `Deploy target is not configured: ${deployment.deployTarget}`,
      now: now(),
    });
    return;
  }

  // CAS pending → deploying. A lost race means someone already advanced it.
  const deploying = updateDeploymentStatus(
    deps.db,
    deployment.id,
    "pending",
    "deploying",
  );
  if (!deploying) return;

  // Persist each adapter progress line as it arrives so a polling client sees
  // diagnostics mid-flight; the terminal patch below writes the final list.
  const logLines: string[] = [];
  const onLog = (line: string) => {
    if (logLines.length >= MAX_DEPLOY_LOG_LINES) return;
    logLines.push(
      logLines.length === MAX_DEPLOY_LOG_LINES - 1
        ? "[deploy log truncated]"
        : (deps.redactor?.redact(line) ?? line),
    );
    setDeploymentLogs(deps.db, deployment.id, logLines);
  };

  try {
    const { url } = await runAdapter(deps, adapter, deploying, onLog);
    finishDeployment(deps.db, deployment, "deploying", {
      finishedAt: now(),
      url,
      logsJson: logLines,
      now: now(),
    });
  } catch (err) {
    const { code, message } = normalizeError(err);
    finishDeployment(deps.db, deployment, "deploying", {
      finishedAt: now(),
      errorCode: code,
      errorMessage: message,
      logsJson: logLines,
      now: now(),
    });
  }
}

/**
 * CAS a deployment to its terminal state and audit `deployment.finished`
 * (outcome success/failure) in the same transaction, so the audit trail cannot
 * diverge from the record. No-op on a lost race.
 */
function finishDeployment(
  db: Db,
  deployment: Deployment,
  from: Deployment["status"],
  patch: {
    finishedAt: Date;
    url?: string;
    errorCode?: string;
    errorMessage?: string;
    logsJson?: string[];
    now: Date;
  },
): void {
  const { now, ...statusPatch } = patch;
  db.transaction((tx) => {
    const to = statusPatch.errorCode ? "failed" : "succeeded";
    const updated = updateDeploymentStatus(
      tx,
      deployment.id,
      from,
      to,
      statusPatch,
    );
    if (!updated) return;
    recordAudit(tx, {
      ownerId: deployment.ownerId,
      actor: deployment.ownerId,
      action: "deployment.finished",
      targetType: "deployment",
      targetId: deployment.id,
      outcome: statusPatch.errorCode ? "failure" : "success",
      detail: statusPatch.errorCode
        ? { errorCode: statusPatch.errorCode }
        : { url: statusPatch.url },
      now,
    });
  });
}

/**
 * Resolve the deploy source directory, rejecting any `artifactPath` that
 * escapes the run's artifact directory. The API schema already rejects
 * traversal lexically; this re-check on the resolved path is defence in depth
 * for non-HTTP callers, so a deploy can never publish another run's artifacts.
 */
function resolveSourceDir(runDir: string, artifactPath: string | null): string {
  if (!artifactPath) return runDir;
  if (isAbsolute(artifactPath)) {
    throw new DeployError(`artifactPath must be relative: ${artifactPath}`);
  }
  const resolved = resolve(runDir, artifactPath);
  const rel = relative(runDir, resolved);
  if (rel.startsWith("..")) {
    throw new DeployError(
      `artifactPath escapes the run's artifact directory: ${artifactPath}`,
    );
  }
  return resolved;
}

/** Resolve the source directory and invoke the adapter. */
async function runAdapter(
  deps: DeployExecutorDeps,
  adapter: DeployAdapter,
  deployment: Deployment,
  onLog: (line: string) => void,
): Promise<{ url: string }> {
  const runDir = deps.artifactStore.runDir(deployment.runId);
  const sourceDir = resolveSourceDir(runDir, deployment.artifactPath);

  return adapter.deploy({
    deploymentId: deployment.id,
    runId: deployment.runId,
    sourceDir,
    onLog,
  });
}

/** Extract a stable `{ code, message }` for the deployment's error fields. */
function normalizeError(err: unknown): { code: string; message: string } {
  if (err instanceof AppError) return { code: err.code, message: err.message };
  if (err instanceof Error)
    return { code: "DEPLOY_ERROR", message: err.message };
  return { code: "DEPLOY_ERROR", message: String(err) };
}
