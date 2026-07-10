import {
  listRunsByStatus,
  listRunsWithRuntimeRef,
  setArtifactsCollectedAt,
  setRuntimeRef,
} from "../../storage/repositories/run-repository.js";
import { recordAudit } from "../audit/audit-service.js";
import { executeRun, type ExecutorDeps } from "./executor.js";
import { transition } from "./state-machine.js";
import type { Db } from "../../storage/db.js";
import type { Run } from "../../storage/schema.js";
import type { ProviderRegistry } from "../../adapters/runtime/registry.js";

/**
 * In-process worker (docs/design/run-lifecycle.md §2, §4, §6).
 *
 * A single worker started at boot with two responsibilities on an interval
 * (plus an immediate nudge after a create):
 *  1. Pickup: drive `queued` runs through the execution pipeline.
 *  2. Deadline enforcement: transition overdue non-terminal runs to `timed_out`.
 *
 * It also owns the per-run {@link AbortController} map, so cancellation (from the
 * API) and timeout (from the poller) can interrupt an in-flight `exec`. All work
 * is re-derived from the DB, so the worker is stateless across restarts apart
 * from the crash-recovery sweep in {@link recoverInFlightRuns}.
 */

const DEFAULT_POLL_INTERVAL_MS = 1000;

export interface WorkerOptions {
  pollIntervalMs?: number;
  now?: () => Date;
}

export class Worker {
  private readonly pollIntervalMs: number;
  private readonly now: () => Date;
  /** Runs currently executing on their own async task → their abort controller. */
  private readonly inFlight = new Map<string, AbortController>();
  private timer: NodeJS.Timeout | undefined;
  private ticking = false;
  private stopped = false;

  constructor(
    private readonly db: Db,
    private readonly providers: ProviderRegistry,
    private readonly executorDeps: ExecutorDeps,
    options: WorkerOptions = {},
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.now = options.now ?? (() => new Date());
  }

  /** Start the poll loop. Call {@link recoverInFlightRuns} before this at boot. */
  start(): void {
    this.stopped = false;
    this.timer = setInterval(() => this.tick(), this.pollIntervalMs);
    // Do not keep the process alive solely for the poll timer.
    this.timer.unref?.();
  }

  /** Stop polling and abort any in-flight runs (for shutdown/tests). */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const controller of this.inFlight.values()) controller.abort();
    await this.drain();
  }

  /** Immediate nudge fired after `POST /runs` to minimise queue latency (§2). */
  nudge(): void {
    this.tick();
  }

  /**
   * Signal cancellation for a run being executed. The state transition to
   * `cancelled` is owned by the run service's CAS; this only interrupts the
   * in-flight `exec` so the executor's cleanup runs promptly. No-op if the run
   * is not currently executing on this worker (e.g. still `queued`).
   */
  cancel(runId: string): void {
    this.inFlight.get(runId)?.abort();
  }

  /**
   * One poll cycle: enforce deadlines, then pick up queued work. Synchronous —
   * it only starts pipeline tasks (fire-and-forget) and never awaits them, so a
   * slow run cannot stall the poll loop.
   */
  private tick(): void {
    if (this.stopped || this.ticking) return;
    this.ticking = true;
    try {
      this.enforceDeadlines();
      this.pickupQueued();
    } finally {
      this.ticking = false;
    }
  }

  /**
   * Deadline poller (§4): the control plane is the timeout authority. Transition
   * overdue `provisioning`/`running` runs to `timed_out` and abort their exec.
   */
  private enforceDeadlines(): void {
    const now = this.now();
    for (const status of ["provisioning", "running"] as const) {
      for (const run of listRunsByStatus(this.db, status)) {
        if (!run.deadlineAt || run.deadlineAt > now) continue;
        const moved = transition(this.db, run.id, run.status, "timed_out", {
          finishedAt: now,
          errorCode: "TIMED_OUT",
          errorMessage: `Run exceeded its ${run.timeoutSeconds}s timeout.`,
        });
        // On a won CAS, interrupt exec; the executor's finally then cleans up.
        if (moved) this.cancel(run.id);
      }
    }
  }

  /** Pickup (§2): start a pipeline task per queued run not already in flight. */
  private pickupQueued(): void {
    for (const run of listRunsByStatus(this.db, "queued")) {
      if (this.inFlight.has(run.id)) continue;
      this.spawn(run);
    }
  }

  /** Launch one run's pipeline on its own task, tracking its abort controller. */
  private spawn(run: Run): void {
    const provider = this.providers.get(run.provider);
    if (!provider) {
      // `POST /runs` accepts any provider string by design (the run is queued
      // before the registry is consulted); an unknown/disabled provider is
      // failed here at pickup rather than left queued forever.
      transition(this.db, run.id, "queued", "failed", {
        finishedAt: this.now(),
        errorCode: "PROVIDER_NOT_CONFIGURED",
        errorMessage: `Provider not configured: ${run.provider}`,
      });
      return;
    }

    const controller = new AbortController();
    this.inFlight.set(run.id, controller);
    void executeRun(
      this.executorDeps,
      provider,
      run,
      controller.signal,
    ).finally(() => {
      this.inFlight.delete(run.id);
    });
  }

  /** Wait until all in-flight tasks have settled (test/shutdown helper). */
  private async drain(): Promise<void> {
    while (this.inFlight.size > 0) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

/**
 * Crash-recovery sweep (§6). Run once at boot, before the server listens and
 * before the worker starts: mark every non-terminal run `failed`, then destroy
 * every runtime still recorded on any run — terminal or not — so no run
 * dangles and no runtime leaks across a restart. Refs are cleared after a
 * successful destroy, so a surviving ref on a terminal run means the restart
 * hit the window between the terminal transition and the executor's cleanup.
 */
export async function recoverInFlightRuns(
  db: Db,
  providers: ProviderRegistry,
  now: () => Date = () => new Date(),
): Promise<void> {
  for (const status of ["queued", "provisioning", "running"] as const) {
    for (const run of listRunsByStatus(db, status)) {
      // A run whose deadline passed while the orchestrator was down would have
      // been timed out by the deadline poller — report that, not the restart.
      const overdue = run.deadlineAt != null && run.deadlineAt <= now();
      transition(db, run.id, run.status, overdue ? "timed_out" : "failed", {
        finishedAt: now(),
        errorCode: overdue ? "TIMED_OUT" : "ORCHESTRATOR_RESTARTED",
        errorMessage: overdue
          ? `Run exceeded its ${run.timeoutSeconds}s timeout.`
          : "Run was interrupted by an orchestrator restart.",
      });
      // The executor that would have collected artifacts died with the
      // restart: the (empty) artifact list is final, so settle it now and
      // clients stop polling for it.
      setArtifactsCollectedAt(db, run.id, now());
    }
  }
  for (const run of listRunsWithRuntimeRef(db)) {
    // A surviving ref can also mean the restart hit the window between the
    // terminal transition and collection — whatever was persisted is final.
    setArtifactsCollectedAt(db, run.id, now());
    await destroyRecordedRuntime(db, providers, run, now);
  }
}

/** Best-effort destroy of a run's persisted runtime handle during recovery. */
async function destroyRecordedRuntime(
  db: Db,
  providers: ProviderRegistry,
  run: Run,
  now: () => Date,
): Promise<void> {
  const ref = run.runtimeRefJson;
  if (!ref) return;
  const provider = providers.get(run.provider);
  if (!provider) return;

  const refId = (ref as { id?: unknown }).id;
  let outcome: "success" | "failure" = "success";
  try {
    await provider.destroy({
      id: typeof refId === "string" ? refId : run.id,
      raw: (ref as { raw?: unknown }).raw,
    });
    // Cleared only on success, so the next boot retries a failed destroy.
    setRuntimeRef(db, run.id, null);
  } catch {
    outcome = "failure";
  }
  recordAudit(db, {
    ownerId: run.ownerId,
    actor: run.ownerId,
    action: "runtime.destroyed",
    targetType: "run",
    targetId: run.id,
    outcome,
    now: now(),
  });
}
