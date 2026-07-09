import type {
  Artifact,
  AuditLog,
  Deployment,
  Run,
  RunLog,
} from "../storage/schema.js";

/**
 * DB row → wire shape mappers (docs/design/api-design.md §1).
 *
 * The database stores epoch-ms `Date`s and JSON columns with internal names
 * (`envJson`, `secretRefsJson`, …). Responses expose a curated, stable shape:
 * ISO-8601 timestamps, camelCase fields, and — critically — no secret values
 * and no internal bookkeeping (`idempotencyPayloadHash`, `runtimeRefJson`).
 * `secretRefs` are echoed as names only; secret *values* never enter a row in
 * the first place, so there is nothing to redact here.
 *
 * These functions produce plain objects; the per-route response Zod schema is
 * the authoritative contract and will reject anything that drifts.
 */

/** ISO-8601 string for a nullable timestamp column. */
function iso(date: Date | null): string | null {
  return date ? date.toISOString() : null;
}

/** Full run representation for `GET /runs/:id`. */
export function serializeRun(run: Run) {
  return {
    id: run.id,
    ownerId: run.ownerId,
    status: run.status,
    source: { repoUrl: run.sourceRepoUrl, ref: run.sourceRef },
    agentType: run.agentType,
    prompt: run.prompt,
    provider: run.provider,
    env: run.envJson,
    secretRefs: run.secretRefsJson,
    timeoutSeconds: run.timeoutSeconds,
    artifactPaths: run.artifactPathsJson,
    errorCode: run.errorCode,
    errorMessage: run.errorMessage,
    createdAt: run.createdAt.toISOString(),
    startedAt: iso(run.startedAt),
    finishedAt: iso(run.finishedAt),
    // Collection trails the terminal transition; non-null means the artifact
    // list is final and clients can stop polling (run-lifecycle §3.4).
    artifactsCollectedAt: iso(run.artifactsCollectedAt),
  };
}

/** Condensed run representation for list rows (`GET /runs`). */
export function serializeRunSummary(run: Run) {
  return {
    id: run.id,
    status: run.status,
    agentType: run.agentType,
    provider: run.provider,
    createdAt: run.createdAt.toISOString(),
    finishedAt: iso(run.finishedAt),
  };
}

/** A single log entry for `GET /runs/:id/logs`. */
export function serializeLogEntry(log: RunLog) {
  return {
    seq: log.seq,
    timestamp: log.timestamp.toISOString(),
    stream: log.stream,
    content: log.content,
  };
}

/** Artifact metadata for `GET /runs/:id/artifacts`. */
export function serializeArtifact(artifact: Artifact) {
  return {
    path: artifact.path,
    size: artifact.size,
    contentType: artifact.contentType,
  };
}

/** Deployment representation for `POST /deployments` and `GET /deployments/:id`. */
export function serializeDeployment(deployment: Deployment) {
  return {
    id: deployment.id,
    runId: deployment.runId,
    deployTarget: deployment.deployTarget,
    artifactPath: deployment.artifactPath,
    status: deployment.status,
    url: deployment.url,
    errorCode: deployment.errorCode,
    errorMessage: deployment.errorMessage,
    // Rows predating the logs column have NULL; expose a stable array shape.
    logs: deployment.logsJson ?? [],
    createdAt: deployment.createdAt.toISOString(),
    finishedAt: iso(deployment.finishedAt),
  };
}

/** Audit entry for `GET /audit-logs`. */
export function serializeAuditLog(log: AuditLog) {
  return {
    id: log.id,
    action: log.action,
    targetType: log.targetType,
    targetId: log.targetId,
    outcome: log.outcome,
    detail: log.detailJson,
    createdAt: log.createdAt.toISOString(),
  };
}
