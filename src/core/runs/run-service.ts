import { createHash } from "node:crypto";
import {
  countRunsForOwner,
  getRunByIdempotencyKey,
  getRunForOwner,
  insertRun,
  listRunsForOwner,
} from "../../storage/repositories/run-repository.js";
import { newRunId } from "../../storage/ids.js";
import { recordAudit } from "../audit/audit-service.js";
import { IdempotencyKeyConflictError, RunNotFoundError } from "../errors.js";
import { InvalidStateError } from "../errors.js";
import { transition } from "./state-machine.js";
import type { Db } from "../../storage/db.js";
import type { Run } from "../../storage/schema.js";

/**
 * Run service (docs/design/api-design.md §2, security §3).
 *
 * Owns the create/list/get/cancel surface for runs, threading `ownerId` through
 * every call so tenant isolation is enforced at the data layer (§1). Create is
 * idempotent via the `(owner_id, idempotency_key)` unique index (§3): insert
 * first, resolve a conflict into "return existing" or `IDEMPOTENCY_KEY_CONFLICT`
 * by comparing the payload hash. The run insert and its `run.created` audit
 * entry commit in one transaction so the trail cannot diverge (§4).
 *
 * This layer does not start execution; it only persists `queued`. The worker
 * (Phase 4) picks the run up. A caller may pass an `onCreated` nudge to wake the
 * worker immediately after commit (run-lifecycle §2).
 */

/** Validated, normalized input for creating a run (post-Zod at the API edge). */
export interface CreateRunInput {
  ownerId: string;
  sourceRepoUrl: string;
  sourceRef?: string | null;
  agentType: string;
  prompt: string;
  provider: string;
  env?: Record<string, string>;
  secretRefs?: string[];
  timeoutSeconds: number;
  artifactPaths?: string[] | null;
  /** Optional idempotency key from the `Idempotency-Key` header (§3). */
  idempotencyKey?: string | null;
}

export interface CreateRunResult {
  run: Run;
  /** True when an existing run was returned via idempotent replay (§3). */
  replayed: boolean;
}

export interface CreateRunOptions {
  now?: () => Date;
  /** Fired after a brand-new run commits, to nudge the worker (not on replay). */
  onCreated?: (run: Run) => void;
}

/**
 * Fields that define a run's identity for idempotency. Excludes the key itself
 * and any server-assigned values; two requests with the same key are "the same"
 * iff these match.
 */
function idempotencyPayloadHash(input: CreateRunInput): string {
  const canonical = JSON.stringify({
    sourceRepoUrl: input.sourceRepoUrl,
    sourceRef: input.sourceRef ?? null,
    agentType: input.agentType,
    prompt: input.prompt,
    provider: input.provider,
    env: sortedRecord(input.env ?? {}),
    secretRefs: [...(input.secretRefs ?? [])].sort(),
    timeoutSeconds: input.timeoutSeconds,
    artifactPaths: input.artifactPaths ?? null,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/** Stable key ordering so `{a,b}` and `{b,a}` hash identically. */
function sortedRecord(record: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    out[key] = value;
  }
  return out;
}

/**
 * Create a run as `queued`. Idempotent when `idempotencyKey` is present:
 * returns the existing run on a matching replay, or throws
 * {@link IdempotencyKeyConflictError} when the key was reused with a different
 * payload (§3).
 */
export function createRun(
  db: Db,
  input: CreateRunInput,
  options: CreateRunOptions = {},
): CreateRunResult {
  const now = options.now?.() ?? new Date();
  const payloadHash = input.idempotencyKey
    ? idempotencyPayloadHash(input)
    : null;

  const run: Run = {
    id: newRunId(),
    ownerId: input.ownerId,
    status: "queued",
    sourceRepoUrl: input.sourceRepoUrl,
    sourceRef: input.sourceRef ?? null,
    agentType: input.agentType,
    prompt: input.prompt,
    provider: input.provider,
    envJson: input.env ?? {},
    secretRefsJson: input.secretRefs ?? [],
    timeoutSeconds: input.timeoutSeconds,
    artifactPathsJson: input.artifactPaths ?? null,
    idempotencyKey: input.idempotencyKey ?? null,
    idempotencyPayloadHash: payloadHash,
    deadlineAt: null,
    runtimeRefJson: null,
    baseSha: null,
    errorCode: null,
    errorMessage: null,
    createdAt: now,
    startedAt: null,
    finishedAt: null,
    artifactsCollectedAt: null,
  };

  let created: Run;
  try {
    created = db.transaction((tx) => {
      const inserted = insertRun(tx, run);
      recordAudit(tx, {
        ownerId: inserted.ownerId,
        actor: inserted.ownerId,
        action: "run.created",
        targetType: "run",
        targetId: inserted.id,
        outcome: "success",
        now,
      });
      return inserted;
    });
  } catch (err) {
    // A unique-index conflict means the key already exists for this owner (§3).
    if (input.idempotencyKey && isUniqueConflict(err)) {
      const existing = getRunByIdempotencyKey(
        db,
        input.ownerId,
        input.idempotencyKey,
      );
      if (existing) {
        if (existing.idempotencyPayloadHash === payloadHash) {
          return { run: existing, replayed: true };
        }
        throw new IdempotencyKeyConflictError();
      }
    }
    throw err;
  }

  options.onCreated?.(created);
  return { run: created, replayed: false };
}

/** Fetch one run, scoped to its owner. Throws `RUN_NOT_FOUND` on miss (§1). */
export function getRun(db: Db, ownerId: string, id: string): Run {
  const run = getRunForOwner(db, ownerId, id);
  if (!run) throw new RunNotFoundError(id);
  return run;
}

export interface ListRunsResult {
  items: Run[];
  limit: number;
  offset: number;
}

/** List an owner's runs, newest first. */
export function listRuns(
  db: Db,
  ownerId: string,
  opts: { limit: number; offset?: number },
): ListRunsResult {
  const items = listRunsForOwner(db, ownerId, opts);
  return { items, limit: opts.limit, offset: opts.offset ?? 0 };
}

/** Total count of an owner's runs, for the pagination envelope (§api-design §1). */
export function countRuns(db: Db, ownerId: string): number {
  return countRunsForOwner(db, ownerId);
}

export interface CancelRunOptions {
  now?: () => Date;
  /** Best-effort side effect (abort exec, destroy runtime) after the CAS wins. */
  onCancelled?: (run: Run) => void;
}

/**
 * Cancel a run (§2.5, §6.4). Allowed only from `queued`/`provisioning`/
 * `running`; a terminal run throws {@link InvalidStateError}. The CAS →
 * `cancelled` and the `run.cancelled` audit commit together; on a lost race
 * (timeout/completion won first) it also surfaces as `INVALID_STATE`.
 */
export function cancelRun(
  db: Db,
  ownerId: string,
  id: string,
  options: CancelRunOptions = {},
): Run {
  const run = getRun(db, ownerId, id);
  const now = options.now?.() ?? new Date();

  const cancelled = db.transaction((tx) => {
    const moved = transition(tx, run.id, run.status, "cancelled", {
      finishedAt: now,
    });
    if (!moved) {
      // Either already terminal or a concurrent transition won the CAS.
      throw new InvalidStateError(run.status);
    }
    recordAudit(tx, {
      ownerId: moved.ownerId,
      actor: moved.ownerId,
      action: "run.cancelled",
      targetType: "run",
      targetId: moved.id,
      outcome: "success",
      now,
    });
    return moved;
  });

  options.onCancelled?.(cancelled);
  return cancelled;
}

/** True for a SQLite UNIQUE constraint violation. */
function isUniqueConflict(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed/i.test(err.message);
}
