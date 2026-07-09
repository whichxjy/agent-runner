import { updateRunStatus } from "../../storage/repositories/run-repository.js";
import { InvalidStateError } from "../errors.js";
import type { Db } from "../../storage/db.js";
import type { Run, RunStatus } from "../../storage/schema.js";

export { InvalidStateError } from "../errors.js";

/**
 * Run state machine (docs/design/run-lifecycle.md §1).
 *
 * This module is the *sole* writer of `runs.status`. Every transition is a
 * compare-and-set (CAS) UPDATE guarded by an allowed-transition table checked
 * in code first. Competing transitions (cancel vs. timeout vs. natural
 * completion) all race on the same CAS, so exactly one wins and a run can only
 * ever reach a single terminal state (§1.1).
 */

/** Terminal states — no transition leaves them (§1). */
export const TERMINAL_STATUSES = [
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
] as const satisfies readonly RunStatus[];

const TERMINAL_SET = new Set<RunStatus>(TERMINAL_STATUSES);

/** True when `status` is terminal and cannot transition further. */
export function isTerminal(status: RunStatus): boolean {
  return TERMINAL_SET.has(status);
}

/**
 * Allowed transitions (§1). Keys are the current state; values are the states
 * reachable from it. Terminal states map to an empty set. Any pair not present
 * here is rejected before the CAS with `INVALID_STATE`.
 */
export const ALLOWED_TRANSITIONS: Record<RunStatus, readonly RunStatus[]> = {
  // `queued → failed` covers crash recovery (§6, which fails every non-terminal
  // run) and a queued run whose provider is unregistered — neither ever entered
  // provisioning, so routing them through it would be a lie.
  queued: ["provisioning", "failed", "cancelled"],
  provisioning: ["running", "failed", "cancelled", "timed_out"],
  running: ["succeeded", "failed", "cancelled", "timed_out"],
  succeeded: [],
  failed: [],
  cancelled: [],
  timed_out: [],
};

/** True when `from → to` is a declared legal transition. */
export function canTransition(from: RunStatus, to: RunStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

/** Side fields a transition may set alongside the status change. */
export type TransitionPatch = Partial<
  Pick<
    Run,
    | "startedAt"
    | "finishedAt"
    | "deadlineAt"
    | "runtimeRefJson"
    | "errorCode"
    | "errorMessage"
  >
>;

/**
 * Attempt a state transition.
 *
 * Rejects an illegal `from → to` pair up front with {@link InvalidStateError}.
 * For a legal pair it performs the CAS: returns the updated {@link Run} if this
 * caller won the transition, or `undefined` if the run was no longer in `from`
 * (someone else already moved it — a no-op the caller should treat as "lost the
 * race", §1.1).
 */
export function transition(
  db: Db,
  id: string,
  from: RunStatus,
  to: RunStatus,
  patch: TransitionPatch = {},
): Run | undefined {
  if (!canTransition(from, to)) {
    throw new InvalidStateError(from, to);
  }
  return updateRunStatus(db, id, from, to, patch);
}
