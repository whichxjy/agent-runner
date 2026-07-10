import { sql } from "drizzle-orm";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

/**
 * Relational schema for Agent Runner (docs/design/data-model.md §3).
 *
 * Conventions (§2):
 * - IDs are unguessable prefixed nanoids (see storage/ids.ts); stored as text PK.
 * - Timestamps are epoch milliseconds via `{ mode: 'timestamp_ms' }`.
 * - Enums are `text` with a compile-time union enforced by `{ enum: [...] }`.
 * - Structured config is JSON text via `{ mode: 'json' }`, validated by Zod
 *   at the service boundary before it reaches these tables.
 * - Every tenant-owned table carries `owner_id` and is always queried with an
 *   `owner_id` predicate (§6.1).
 */

export const RUN_STATUSES = [
  "queued",
  "provisioning",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

// `agent` is the agent process's stdout (its answer), distinguished from the
// `stdout` of clone/setup commands so the UI can highlight it.
export const LOG_STREAMS = ["stdout", "stderr", "system", "agent"] as const;
export type LogStream = (typeof LOG_STREAMS)[number];

export const DEPLOYMENT_STATUSES = [
  "pending",
  "deploying",
  "succeeded",
  "failed",
] as const;
export type DeploymentStatus = (typeof DEPLOYMENT_STATUSES)[number];

export const AUDIT_OUTCOMES = ["success", "failure"] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

/** Provider-specific handle used to reach/destroy a runtime during cleanup. */
export type RuntimeRef = Record<string, unknown>;

/**
 * `runs` — the central business record (§3.1). Idempotency is carried inline
 * on this table (§3.6): `idempotency_key` + `idempotency_payload_hash` plus the
 * partial unique index below.
 */
export const runs = sqliteTable(
  "runs",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").notNull(),
    status: text("status", { enum: RUN_STATUSES }).notNull(),
    sourceRepoUrl: text("source_repo_url").notNull(),
    sourceRef: text("source_ref"),
    agentType: text("agent_type").notNull(),
    prompt: text("prompt").notNull(),
    provider: text("provider").notNull(),
    envJson: text("env_json", { mode: "json" })
      .$type<Record<string, string>>()
      .notNull(),
    secretRefsJson: text("secret_refs_json", { mode: "json" })
      .$type<string[]>()
      .notNull(),
    timeoutSeconds: integer("timeout_seconds").notNull(),
    artifactPathsJson: text("artifact_paths_json", { mode: "json" }).$type<
      string[]
    >(),
    idempotencyKey: text("idempotency_key"),
    idempotencyPayloadHash: text("idempotency_payload_hash"),
    deadlineAt: integer("deadline_at", { mode: "timestamp_ms" }),
    runtimeRefJson: text("runtime_ref_json", {
      mode: "json",
    }).$type<RuntimeRef>(),
    // Source HEAD captured right after clone, used as the base for the
    // `changes.patch` artifact (docs/design/run-lifecycle.md §3.4).
    baseSha: text("base_sha"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
    // Set once post-terminal artifact collection has settled (collected,
    // skipped, or failed — the artifact list is final). Collection trails the
    // terminal transition (run-lifecycle §3), so clients poll artifacts until
    // this is non-null. Null on runs that predate the column.
    artifactsCollectedAt: integer("artifacts_collected_at", {
      mode: "timestamp_ms",
    }),
  },
  (table) => [
    index("runs_owner_created_idx").on(table.ownerId, table.createdAt),
    index("runs_status_idx").on(table.status),
    // §3.6 race-safe idempotency: partial so keyless runs are exempt.
    uniqueIndex("runs_owner_idempotency_key_idx")
      .on(table.ownerId, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} IS NOT NULL`),
  ],
);

/**
 * `run_logs` — append-only log chunks (§3.2). Composite PK `(run_id, seq)`
 * makes cursor polling (`?after=`) a range scan and guarantees ordering.
 */
export const runLogs = sqliteTable(
  "run_logs",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    seq: integer("seq").notNull(),
    timestamp: integer("timestamp", { mode: "timestamp_ms" }).notNull(),
    stream: text("stream", { enum: LOG_STREAMS }).notNull(),
    content: text("content").notNull(),
  },
  (table) => [primaryKey({ columns: [table.runId, table.seq] })],
);

/**
 * `artifacts` — metadata only; bytes live on disk at
 * `data/artifacts/<runId>/` (§3.3).
 */
export const artifacts = sqliteTable(
  "artifacts",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    path: text("path").notNull(),
    size: integer("size").notNull(),
    contentType: text("content_type").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("artifacts_run_idx").on(table.runId),
    uniqueIndex("artifacts_run_path_idx").on(table.runId, table.path),
  ],
);

/** `deployments` — deployment records and their own lifecycle (§3.4). */
export const deployments = sqliteTable(
  "deployments",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    ownerId: text("owner_id").notNull(),
    deployTarget: text("deploy_target").notNull(),
    artifactPath: text("artifact_path"),
    status: text("status", { enum: DEPLOYMENT_STATUSES }).notNull(),
    url: text("url"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    // Adapter progress lines, updated while the deploy executes so a polling
    // client sees diagnostics both mid-flight and after the terminal state.
    logsJson: text("logs_json", { mode: "json" }).$type<string[]>(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    index("deployments_run_idx").on(table.runId),
    index("deployments_owner_idx").on(table.ownerId),
  ],
);

/** `audit_logs` — one row per auditable action (§3.5). */
export const auditLogs = sqliteTable(
  "audit_logs",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").notNull(),
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    outcome: text("outcome", { enum: AUDIT_OUTCOMES }).notNull(),
    detailJson: text("detail_json", {
      mode: "json",
    }).$type<Record<string, unknown>>(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("audit_logs_owner_created_idx").on(table.ownerId, table.createdAt),
  ],
);

export type Run = InferSelectModel<typeof runs>;
export type NewRun = InferInsertModel<typeof runs>;
export type RunLog = InferSelectModel<typeof runLogs>;
export type NewRunLog = InferInsertModel<typeof runLogs>;
export type Artifact = InferSelectModel<typeof artifacts>;
export type NewArtifact = InferInsertModel<typeof artifacts>;
export type Deployment = InferSelectModel<typeof deployments>;
export type NewDeployment = InferInsertModel<typeof deployments>;
export type AuditLog = InferSelectModel<typeof auditLogs>;
export type NewAuditLog = InferInsertModel<typeof auditLogs>;
