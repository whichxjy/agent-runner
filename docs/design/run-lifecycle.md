# Run Lifecycle & Orchestration

Status: **accepted** (2026-07)

How a run moves from `queued` to a terminal state: the state machine, the in-process worker loop, the execution pipeline, and the enforcement of timeout, cancellation, cleanup, and crash recovery. This is the heart of the control plane's business logic (`§3.2`, `§6.3`, `§6.4`, `§6.8`).

## 1. State machine

```
queued ──▶ provisioning ──▶ running ──▶ succeeded
   │            │              │    └──▶ failed
   │            │              │
   └────────────┴──────────────┴──▶ cancelled     (via POST /runs/:id/cancel)
                └──────────────┴──▶ timed_out      (via deadline poller)
                └──────────────┴──▶ failed         (provider/setup error)
```

Terminal states: `succeeded`, `failed`, `cancelled`, `timed_out`. No transitions leave a terminal state.

### 1.1 Atomicity (`§3.2`)

Every transition is a **compare-and-set** UPDATE:

```sql
UPDATE runs SET status = :next, ...
WHERE id = :id AND status = :expected;
```

- If it updates 1 row, the caller "won" the transition and proceeds with side effects (start clock, spawn work, destroy runtime).
- If it updates 0 rows, someone else already transitioned the run. The caller treats it as a no-op.

This guarantees **competing transitions never produce two terminal states** (`§3.2`): cancel vs. timeout vs. natural completion all race on the same compare-and-set; exactly one wins. The state machine module (`core/runs/state-machine.ts`) is the *sole* writer of `runs.status`.

Allowed transition table (enforced in code before the CAS):

| From          | To                                   | Trigger |
| :------------ | :----------------------------------- | :------ |
| queued        | provisioning                         | worker pickup |
| queued        | cancelled                            | cancel |
| queued        | failed                               | crash recovery (§6) / unregistered provider |
| provisioning  | running                              | agent started |
| provisioning  | failed                               | provider/setup error |
| provisioning  | cancelled / timed_out                | cancel / deadline |
| running       | succeeded / failed                   | agent exit code |
| running       | cancelled / timed_out                | cancel / deadline |

Any other transition request → `INVALID_STATE` (rejected before the CAS).

## 2. Scheduling: the worker loop (`§3.2`)

A single in-process worker (`core/runs/worker.ts`), started at boot. No external queue (`§9`). It runs two responsibilities on an interval (and can be nudged immediately after a create):

1. **Deadline enforcement (timeout poller):** find non-terminal runs whose `deadline_at` has passed and transition them to `timed_out` (see §4). Runs first in each tick, before pickup.
2. **Pickup:** find `queued` runs and drive each through the execution pipeline. Pickup order is unordered (the status query has no `ORDER BY`), not guaranteed oldest-first — acceptable because `queued` is typically brief. There is no concurrency cap in v1 (`§9`); each picked run is executed on its own async task.

Because the worker is the only scheduler and re-derives all work from the DB, its state is fully recoverable after a restart (§6).

## 3. Execution pipeline (`core/runs/executor.ts`)

For one picked-up run, driven per phase; each phase both does I/O (via the provider adapter) and performs an atomic transition.

```
1. TRANSITION queued → provisioning        (CAS; on failure, abort — run was cancelled)
   · set started_at, set deadline_at = now + timeoutSeconds   (clock starts here, §6.3)
   · audit: none yet (created already audited)

2. PROVISION
   · provider.create({ runId }) → RuntimeHandle
   · persist runtime_ref_json immediately (so cleanup survives a crash)
   · git clone source.repoUrl @ ref into workspace  (via exec; a non-zero
     exit is retried up to 3 attempts with a short backoff — transient
     network flakes shouldn't fail the run — then CLONE_FAILED)
   · capture base_sha = git rev-parse HEAD           (diff base for §3.4)
   · inject demo stub agent via uploadFile — ONLY when agentType = "stub",
     and under the `.agent-runner/` prefix so it stays out of artifacts and
     changes.patch; real agents see the cloned repo exactly as-is   (§3.3)
   · run setupCommands (streamed to logs); non-zero exit → fail the run.
     A setup command that installs agent tooling puts it under the
     `.agent-runner/` prefix inside the workspace (e.g. the claude-code
     template's `npm install --prefix`), which artifact collection and the
     changes.patch diff both exclude — the repo tree itself stays pristine

3. TRANSITION provisioning → running       (CAS; on failure, abort — cancelled/timed_out)
   · audit: agent.started

4. EXECUTE
   · resolve secret refs from env; register values for redaction (§6.2)
   · provider.exec({ command: template(prompt as argv), env, signal })
   · stream stdout/stderr → log-pipeline → redact → run_logs
     (the agent exec's stdout is tagged as the `agent` stream so the UI can
     highlight the answer; clone/setup output stays `stdout`)

5. TRANSITION running → succeeded|failed   (CAS by exit code: 0 → succeeded)

6. COLLECT ARTIFACTS  (best-effort, in the executor's finally — runs AFTER the
   terminal transition, on EVERY terminal path, §3.4)
   · default scope = whole workspace ("."): the agent's output is the
     modified repo tree, not a hand-picked output/. A run MAY pin explicit
     artifactPaths to override.
   · default scope only: build changes.patch (git add -A -N && git diff
     base_sha as ONE buffered exec — collection sits on the latency-critical
     "run finished → artifacts visible" path, and each remote exec costs
     round-trips; both commands carry the workspace-filter exclusions as git
     pathspecs, so agent tooling, dependency trees, and secret files stay out
     of the diff even when the cloned repo has no .gitignore) and add it as
     the leading
     artifact — shows "what the agent changed", independent of whether it
     committed or pushed.
   · default scope only: apply the workspace filter — prune .git/node_modules/…
     during the walk, and drop secret files (.env, *.pem, id_rsa, …) from the
     collected set (§6.2 secrets boundary).
   · bulk fetch when the provider supports it: downloadWorkspaceTar (one
     in-runtime tar + one download) → extract in the control plane; otherwise
     listFiles(paths) → downloadFile each. An archive failure (other than the
     cap) falls back to the per-file walk.
   · enforce 100 MB total cap BEFORE persisting; overflow → abort collection,
     write a system log line, do NOT change terminal status (no audit entry —
     there is no matching audit action)
   · persist bytes to data/artifacts/<runId>/, write artifacts metadata rows
   · finally: stamp artifacts_collected_at — whatever the outcome (collected,
     skipped, failed), the artifact list is now final; clients poll artifacts
     until this is non-null

7. CLEANUP  (always, §6.8)
   · provider.destroy(handle)   (idempotent)
   · audit: runtime.destroyed
```

Ordering guarantees:

- **The terminal status is decided before collection** (step 5 before 6): the status reflects the agent's outcome the moment exec returns, and a remote workspace download — potentially minutes — cannot eat into the timeout budget or blur cancellation semantics. The cost is a window where a run is terminal but its artifact list is still growing; `artifacts_collected_at` closes it (null → still settling, non-null → final).
- **Artifacts are collected before destroy** (`§3.2`, step 6 before 7).
- **A collection failure never changes terminal status** (`§3.4`): a run can be `succeeded` with zero artifacts + a recorded collection error.
- If provisioning fails (step 2), the run goes `provisioning → failed`, and cleanup (step 7) still runs to destroy any partially-created runtime.

## 4. Timeout (`§6.3`)

- **Authority is the control plane, never the runtime.** The deadline poller (part of the worker loop) is the source of truth; an in-runtime `timeout` wrapper may be added as defense-in-depth but is not trusted.
- `deadline_at` is set when the run enters `provisioning` (queue time does not consume the budget, `§6.3`). Default 3600s, hard cap 86400s.
- Poller: `SELECT runs WHERE status IN (provisioning, running) AND deadline_at
  <= now`. For each, attempt CAS → `timed_out` (setting `finished_at`,
  `error_code = TIMED_OUT`, and an error message naming the exceeded budget); on success, abort the exec (`AbortSignal`). The poller never destroys the runtime itself: once exec unblocks, the executor's `finally` runs best-effort artifact collection and then `provider.destroy` (§3 steps 6+7).
- **Poll-based enforcement survives restarts** (`§6.3`): after a crash the deadline is still in the DB; the poller re-detects overdue runs. (Crash recovery in §6 marks in-flight runs `failed` first, so in practice the poller handles only runs that outlive a clean uptime.)

## 5. Cancellation (`§6.4`)

- Allowed from `queued`, `provisioning`, `running` (API rejects others with `INVALID_STATE`).
- `RunService.cancel` attempts CAS → `cancelled` from the current state. On success:
  - audit: `run.cancelled` (committed in the same transaction as the CAS),
  - signal the executor's `AbortSignal` (interrupts `exec` mid-flight).
- Cancel itself does nothing else: once the abort unblocks the pipeline, the executor's `finally` performs best-effort artifact collection (step 6 still runs — partial output is valuable, `§3.4`) and best-effort `provider.destroy`, including a runtime still mid-provisioning (`§6.4`).
- Cancel racing timeout/completion: all three race on the CAS; exactly one terminal state results (§1.1).

## 6. Crash recovery (`§3.2`)

Resuming in-flight runs across restarts is out of scope (`§9`). On startup, before the server listens:

1. `SELECT runs WHERE status IN (queued, provisioning, running)`.
2. For each: CAS → `failed` with `error_code = ORCHESTRATOR_RESTARTED` — or `timed_out` with `error_code = TIMED_OUT` when the run's deadline passed during the downtime (the deadline poller would have timed it out had the process been alive; report the timeout, not the restart). Either way, stamp `artifacts_collected_at` — the executor that would have collected died with the restart, so whatever artifact list exists is final.
3. `SELECT runs WHERE runtime_ref_json IS NOT NULL` — terminal or not — and best-effort `provider.destroy(runtime_ref_json)` for each (this is why the handle is persisted immediately in step 2 of the pipeline). The ref is cleared after a successful destroy (in the pipeline and here), so a surviving ref always means "runtime not confirmed destroyed": a restart that hits the window between a run's terminal transition and the pipeline's cleanup still gets its runtime swept on the next boot, and a failed destroy is retried on the boot after that. Each swept run also gets `artifacts_collected_at` stamped (if not already): its collection can no longer complete, so the persisted list is final.
4. Audit: `runtime.destroyed` (outcome reflects best-effort success/failure). The entry is written only when a runtime handle was actually recorded AND the run's provider is still registered; a run whose provider is no longer configured is silently skipped (its ref survives for a later boot).

This guarantees no run is left dangling and no orphaned runtime leaks across a restart.

## 7. Cleanup guarantees (`§6.8`)

- A runtime is destroyed exactly when its run reaches a terminal state, times out, or is cancelled — driven by the pipeline (step 7) or the crash-recovery sweep.
- **Cleanup never destroys a runtime of a still-running run** (`§6.8`): destroy is only ever called after a successful CAS into a terminal state (or in recovery, after CAS → failed). The compare-and-set is the interlock — a run that is still `running` cannot have its handle destroyed because no terminal transition has won.
- `provider.destroy` is idempotent, so a retried/duplicated cleanup is safe.

## 8. Deployment lifecycle (`§5`)

Separate, simpler machine (no runtime involved — reads persisted artifacts):

```
pending ──▶ deploying ──▶ succeeded
                     └──▶ failed
```

- `POST /deployments` validates the run is owned + `succeeded` (else `INVALID_STATE`), persists `pending`, audits `deployment.created`, and hands off to an async task.
- The request takes `artifactPath` **or** `workspacePath` (aliases): the whole workspace is persisted under the run's artifact root, so both name a subpath of `data/artifacts/<runId>/`. When both are omitted, the service infers the publish root from the collected artifacts: if every artifact shares a single top-level directory, that directory becomes the site root; if any file sits directly at the run root or the artifacts span multiple top-level directories, it falls back to deploying the entire run root.
- The task: CAS `pending → deploying`, resolve `sourceDir` from `data/artifacts/<runId>/<artifactPath>`, call the deploy adapter (persisting its progress lines onto the record as they arrive), then in one transaction CAS to `succeeded` (store `url`) or `failed` (store error) and audit `deployment.finished` with the matching outcome.
- Multiple deployments per run are independent; earlier ones stay valid (`§5`).

## 9. Concurrency model summary

- One worker task per picked-up run; no cap (`§9`).
- SQLite (WAL) + synchronous `better-sqlite3`: writes serialize at the DB; CAS transitions are the correctness primitive, not locks.
- All timers (poll interval, deadlines) are re-derived from the DB, so the model is stateless across restarts apart from the recovery sweep.

## 10. Requirement traceability

| Requirement | Where satisfied |
| :---------- | :-------------- |
| Atomic single terminal state (`§3.2`) | §1.1 compare-and-set |
| Async create + worker pickup (`§3.2`) | §2 |
| Artifacts before destroy (`§3.2`, `§3.4`) | §3 step 6 < step 7 |
| Timeout authority + restart-survival (`§6.3`) | §4 |
| Cancel from queued/provisioning/running (`§6.4`) | §5 |
| Crash recovery marks in-flight failed (`§3.2`) | §6 |
| Cleanup never touches running runtimes (`§6.8`) | §7 |
| Deployment lifecycle (`§5`) | §8 |

## 11. Open questions (resolved)

- **Worker poll interval / immediate nudge:** resolved — poll every 1s (`DEFAULT_POLL_INTERVAL_MS`, overridable per worker) plus an in-memory `nudge()` fired right after `POST /runs`, so `queued` pickup latency is not bound by the interval; an event-only design was not needed.
- **Timeout precision:** resolved — accepted as-is: poll granularity bounds how far past `deadline_at` a run may run (≤ one poll interval), which is acceptable for the 1h default timeout.
