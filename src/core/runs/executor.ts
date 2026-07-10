import {
  getAgentTemplate,
  resolveCommand,
  STUB_AGENT_PATH,
  type AgentTemplateRegistry,
} from "../../config/agent-templates.js";
import {
  setArtifactsCollectedAt,
  setBaseSha,
  setRuntimeRef,
} from "../../storage/repositories/run-repository.js";
import { recordAudit } from "../audit/audit-service.js";
import { AppError } from "../errors.js";
import { Redactor } from "../secrets/redactor.js";
import { resolveSecrets } from "../secrets/resolver.js";
import {
  ArtifactCapExceededError,
  collectArtifacts,
  DEFAULT_MAX_ARTIFACT_BYTES,
  type ArtifactCandidate,
} from "./artifact-collector.js";
import { extractTarGz } from "./tar-extract.js";
import { LogPipeline } from "./log-pipeline.js";
import { transition } from "./state-machine.js";
import {
  DEFAULT_EXCLUDED_DIRS,
  isExcludedFile,
  toGitPathspecExcludes,
} from "./workspace-filter.js";
import type { ArtifactStore } from "../../storage/artifact-store.js";
import type { Db } from "../../storage/db.js";
import type { Run, RunStatus } from "../../storage/schema.js";
import type {
  RuntimeHandle,
  RuntimeProvider,
} from "../../adapters/runtime/provider.js";

/**
 * Execution pipeline for a single run (docs/design/run-lifecycle.md §3).
 *
 * Drives one picked-up run through: provision → running → execute → collect →
 * terminal → cleanup. Each phase performs an atomic compare-and-set transition
 * (the state machine is the sole `status` writer), so cancel, timeout, and
 * natural completion race on the same CAS and exactly one terminal state
 * results (§1.1).
 *
 * Ownership model: the executor owns collect + destroy in a `finally`, so every
 * terminal path (success, failure, cancel, timeout) collects best-effort and
 * destroys the runtime exactly once. Cancel/timeout only win the CAS and abort
 * the exec `signal`; they never destroy directly — the executor's `finally`
 * does, after exec unblocks (§7). `destroy` is idempotent regardless.
 */

/**
 * When a run declares no explicit `artifactPaths`, the *whole workspace* is the
 * artifact: an agent's output is the modified repo tree, not a hand-picked
 * `output/` (§3.3, §3.4). The workspace filter drops VCS/dependency/secret files
 * from the collected set.
 */
const DEFAULT_ARTIFACT_PATHS = ["."] as const;

/** Artifact holding the agent's diff against the source HEAD (§3.4). */
const CHANGES_PATCH_PATH = "changes.patch";

export interface ExecutorDeps {
  db: Db;
  artifactStore: ArtifactStore;
  templates: AgentTemplateRegistry;
  /** Bytes of the demo stub agent, injected into the workspace at provisioning. */
  stubAgentSource: Buffer | string;
  redactionMinLength: number;
  maxLogBytes?: number;
  maxArtifactBytes?: number;
  /** Environment secret values are resolved from; defaults to `process.env`. */
  secretsEnv?: NodeJS.ProcessEnv;
  now?: () => Date;
  /** Backoff sleep between clone retries; injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

/** Non-provider pipeline failure carrying a stable code for `error_code`. */
class PipelineError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PipelineError";
  }
}

/**
 * Execute one `queued` run end to end on `provider`. Never throws: every
 * failure is captured into the run's terminal state and logs. `signal` wires
 * cancellation/timeout down into `exec`.
 */
export async function executeRun(
  deps: ExecutorDeps,
  provider: RuntimeProvider,
  run: Run,
  signal: AbortSignal,
): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const redactor = new Redactor(deps.redactionMinLength);
  const pipeline = LogPipeline.forRun(deps.db, run.id, redactor, {
    maxBytes: deps.maxLogBytes,
  });

  let handle: RuntimeHandle | undefined;
  // Source HEAD captured after clone; diff base for the changes.patch artifact.
  let baseSha: string | undefined;
  // The status we last successfully transitioned into — the CAS `from` on error.
  let stage: RunStatus = "queued";

  try {
    // ── Step 1: queued → provisioning (clock starts here, §6.3) ──────────
    const startedAt = now();
    const deadlineAt = new Date(
      startedAt.getTime() + run.timeoutSeconds * 1000,
    );
    const provisioning = transition(deps.db, run.id, "queued", "provisioning", {
      startedAt,
      deadlineAt,
    });
    if (!provisioning) {
      // Lost the race — the run was cancelled before pickup. Nothing created.
      return;
    }
    stage = "provisioning";
    pipeline.append("system", "Provisioning runtime.", now());

    // ── Step 2: provision ────────────────────────────────────────────────
    handle = await provider.create({ runId: run.id });
    // Persist the handle immediately so crash-recovery cleanup can find it.
    setRuntimeRef(deps.db, run.id, { id: handle.id, raw: handle.raw });

    await cloneSource(deps, provider, handle, run, pipeline, signal);
    // Capture the source HEAD now, before the agent runs, as the diff base for
    // the `changes.patch` artifact. Best-effort: a repo without git history just
    // yields no baseSha and no patch later.
    baseSha = await captureBaseSha(provider, handle, signal);
    if (baseSha) setBaseSha(deps.db, run.id, baseSha);
    // The demo stub is injected only for stub runs: a real agent must see the
    // cloned repo exactly as-is, not with a foreign script in its workspace.
    // It goes under AGENT_TOOLING_DIR so the workspace filter and the
    // changes.patch pathspecs keep it out of artifacts and the diff.
    if (run.agentType === "stub") {
      await provider.uploadFile(handle, STUB_AGENT_PATH, deps.stubAgentSource);
    }
    await runSetupCommands(deps, provider, handle, run, pipeline, signal);

    // ── Step 3: provisioning → running ───────────────────────────────────
    const running = transition(deps.db, run.id, "provisioning", "running");
    if (!running) {
      // Cancelled/timed_out won during provisioning; finally cleans up.
      return;
    }
    stage = "running";
    recordAudit(deps.db, {
      ownerId: run.ownerId,
      actor: run.ownerId,
      action: "agent.started",
      targetType: "run",
      targetId: run.id,
      outcome: "success",
      now: now(),
    });

    // ── Step 4: execute ──────────────────────────────────────────────────
    // Resolve secrets and register them for redaction *before* the agent runs,
    // so no secret can reach the logs even on the first output chunk (§6.2).
    const secrets = resolveSecrets(
      run.secretRefsJson,
      redactor,
      deps.secretsEnv ?? process.env,
    );
    const template = requireTemplate(deps.templates, run.agentType);
    const command = resolveCommand(template, run.prompt);
    pipeline.append("system", "Starting agent.", now());
    const result = await provider.exec(handle, {
      command,
      env: { ...template.env, ...run.envJson, ...secrets },
      // The agent's stdout is its answer — logged as the `agent` stream so the
      // UI can set it apart from clone/setup output. Stderr stays `stderr`.
      onOutput: (chunk) =>
        pipeline.append(
          chunk.stream === "stdout" ? "agent" : chunk.stream,
          chunk.data,
        ),
      signal,
    });

    // ── Step 6: running → succeeded|failed (by exit code) ────────────────
    // (Step 5 collection runs in `finally`, before destroy, on every path.)
    const terminal: RunStatus = result.exitCode === 0 ? "succeeded" : "failed";
    transition(deps.db, run.id, "running", terminal, {
      finishedAt: now(),
      errorCode: result.exitCode === 0 ? null : "AGENT_FAILED",
      errorMessage:
        result.exitCode === 0
          ? null
          : `Agent exited with code ${result.exitCode}.`,
    });
    // A lost CAS here means cancel/timeout already won — treat as a no-op.
  } catch (err) {
    const { code, message } = normalizeError(err);
    pipeline.append("system", `Run failed: ${message}`, now());
    // Fail from whatever stage we reached; a lost CAS means a terminal
    // transition already won (e.g. cancel), so this is a safe no-op.
    if (stage === "provisioning" || stage === "running") {
      transition(deps.db, run.id, stage, "failed", {
        finishedAt: now(),
        errorCode: code,
        errorMessage: message,
      });
    }
  } finally {
    // ── Step 5 + 7: collect (best-effort) then destroy, on every path ────
    if (handle) {
      await collectBestEffort(
        deps,
        provider,
        handle,
        run,
        baseSha,
        pipeline,
        redactor,
        now,
      );
      await destroyRuntime(deps, provider, handle, run, now);
    }
  }
}

/**
 * Total clone attempts and the backoff before each retry. A `git clone` over
 * the network fails transiently often enough (DNS blips, remote hangups) that
 * failing the whole run on the first non-zero exit is needlessly brittle; git
 * cleans up a failed clone's partial checkout itself, so a retry into the
 * same workspace is safe.
 */
const CLONE_ATTEMPTS = 3;
const CLONE_RETRY_DELAYS_MS = [250, 1000] as const;

/** Clone the source repo into the workspace root via `exec` (§3 step 2). */
async function cloneSource(
  deps: ExecutorDeps,
  provider: RuntimeProvider,
  handle: RuntimeHandle,
  run: Run,
  pipeline: LogPipeline,
  signal: AbortSignal,
): Promise<void> {
  const sleep =
    deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  pipeline.append("system", `Cloning ${run.sourceRepoUrl}.`);
  const command = ["git", "clone", "--depth", "1"];
  if (run.sourceRef) command.push("--branch", run.sourceRef);
  command.push(run.sourceRepoUrl, ".");
  for (let attempt = 1; ; attempt++) {
    const result = await provider.exec(handle, {
      command,
      onOutput: (chunk) => pipeline.append(chunk.stream, chunk.data),
      signal,
    });
    if (result.exitCode === 0) return;
    // Cancellation/timeout aborts the exec; don't retry a run being torn down.
    if (attempt >= CLONE_ATTEMPTS || signal.aborted) {
      throw new PipelineError(
        "CLONE_FAILED",
        `git clone failed with exit code ${result.exitCode}.`,
      );
    }
    pipeline.append(
      "system",
      `git clone failed with exit code ${result.exitCode}; retrying (attempt ${attempt + 1}/${CLONE_ATTEMPTS}).`,
    );
    await sleep(CLONE_RETRY_DELAYS_MS[attempt - 1] ?? 1000);
  }
}

/** Run the agent template's setup commands; a non-zero exit fails the run. */
async function runSetupCommands(
  deps: ExecutorDeps,
  provider: RuntimeProvider,
  handle: RuntimeHandle,
  run: Run,
  pipeline: LogPipeline,
  signal: AbortSignal,
): Promise<void> {
  const template = requireTemplate(deps.templates, run.agentType);
  for (const command of template.setupCommands) {
    pipeline.append("system", `Setup: ${command.join(" ")}`);
    const result = await provider.exec(handle, {
      command,
      env: template.env,
      onOutput: (chunk) => pipeline.append(chunk.stream, chunk.data),
      signal,
    });
    if (result.exitCode !== 0) {
      throw new PipelineError(
        "SETUP_FAILED",
        `Setup command failed with exit code ${result.exitCode}: ${command.join(" ")}`,
      );
    }
  }
}

/**
 * Collect artifacts best-effort (§3.4): discover files under the run's artifact
 * paths, enforce the total cap, and persist. Any failure is logged and swallowed
 * — it never changes the run's terminal status.
 *
 * When the run pins explicit `artifactPaths`, those paths are trusted and
 * collected verbatim. When it defaults to the whole workspace (`["."]`), the
 * workspace filter prunes VCS/dependency/secret files both during the walk
 * (directory pruning) and from the returned set (authoritative content filter),
 * and a synthetic `changes.patch` is added from the agent's git diff.
 *
 * Collection trails the terminal transition (it runs in the executor's
 * `finally`), so `artifacts_collected_at` is stamped once the outcome —
 * collected, skipped, or failed — is known: it tells clients the artifact list
 * is final and they can stop polling.
 */
async function collectBestEffort(
  deps: ExecutorDeps,
  provider: RuntimeProvider,
  handle: RuntimeHandle,
  run: Run,
  baseSha: string | undefined,
  pipeline: LogPipeline,
  redactor: Redactor,
  now: () => Date,
): Promise<void> {
  // Per-step wall-clock timings, reported in the final "Collected …" log line
  // so a slow collection is diagnosable from the run's own logs (each step is
  // remote I/O that can silently stall and retry).
  const collectStartedAt = now().getTime();
  const timings: string[] = [];
  const timed = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    const startedAt = now().getTime();
    try {
      return await fn();
    } finally {
      timings.push(
        `${label} ${((now().getTime() - startedAt) / 1000).toFixed(1)}s`,
      );
    }
  };
  try {
    const isDefaultScope = run.artifactPathsJson == null;
    const paths = run.artifactPathsJson ?? [...DEFAULT_ARTIFACT_PATHS];
    const listOpts = isDefaultScope
      ? { excludeDirs: DEFAULT_EXCLUDED_DIRS }
      : undefined;
    const seen = new Set<string>();
    const candidates: ArtifactCandidate[] = [];

    // A changes.patch built from the agent's diff leads the artifact set so a
    // reviewer sees "what changed" first (default scope only).
    if (isDefaultScope && baseSha) {
      const patch = await timed("patch", () =>
        buildChangesPatch(provider, handle, baseSha),
      );
      if (patch && patch.length > 0) {
        seen.add(CHANGES_PATCH_PATH);
        candidates.push({
          path: CHANGES_PATCH_PATH,
          read: () => Promise.resolve(Buffer.from(patch, "utf8")),
        });
      }
    }

    // Bulk path first: one in-runtime tar + one download when the provider
    // supports it, instead of a round-trip per directory and per file. A cap
    // overflow during extraction is a final verdict (rethrown); any other
    // archive failure degrades to the per-file walk below.
    let workspaceFiles: ArtifactCandidate[] | undefined;
    if (provider.downloadWorkspaceTar) {
      try {
        const archive = await timed("archive", () =>
          provider.downloadWorkspaceTar!(handle, {
            paths,
            excludeDirs: listOpts?.excludeDirs,
          }),
        );
        workspaceFiles = (
          await extractTarGz(archive, {
            maxBytes: deps.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES,
          })
        ).map(({ path, data }) => ({
          path,
          read: () => Promise.resolve(data),
        }));
      } catch (err) {
        if (err instanceof ArtifactCapExceededError) throw err;
        const { message } = normalizeError(err);
        pipeline.append(
          "system",
          `Bulk artifact download failed (${message}); retrying file by file.`,
          now(),
        );
      }
    }
    if (!workspaceFiles) {
      workspaceFiles = await timed("walk", async () => {
        const files: ArtifactCandidate[] = [];
        for (const path of paths) {
          for (const file of await provider.listFiles(handle, path, listOpts)) {
            files.push({
              path: file,
              read: () => provider.downloadFile(handle, file),
            });
          }
        }
        return files;
      });
    }
    for (const candidate of workspaceFiles) {
      if (seen.has(candidate.path)) continue;
      // In default scope, drop secret/noise files the walk/tar could not
      // prune (basename globs — the authoritative content filter).
      if (isDefaultScope && isExcludedFile(candidate.path)) continue;
      seen.add(candidate.path);
      candidates.push(candidate);
    }
    const collected = await timed("store", () =>
      collectArtifacts(deps.db, deps.artifactStore, run.id, candidates, {
        maxBytes: deps.maxArtifactBytes,
        // Text artifacts are redacted before persisting, so a secret the agent
        // wrote into an output file never reaches the artifact store (§2.2).
        redactor,
        now,
      }),
    );
    const totalSeconds = (now().getTime() - collectStartedAt) / 1000;
    pipeline.append(
      "system",
      `Collected ${collected.length} artifact(s) in ${totalSeconds.toFixed(1)}s (${timings.join(", ")}).`,
      now(),
    );
  } catch (err) {
    const { message } = normalizeError(err);
    if (err instanceof ArtifactCapExceededError) {
      pipeline.append(
        "system",
        `Artifact collection skipped: ${message}`,
        now(),
      );
    } else {
      pipeline.append(
        "system",
        `Artifact collection failed: ${message}`,
        now(),
      );
    }
  } finally {
    setArtifactsCollectedAt(deps.db, run.id, now());
  }
}

/**
 * Run a command inside the runtime and return its aggregated stdout. Output is
 * captured, not streamed to the log pipeline — used for git plumbing whose
 * result is data (a SHA, a patch), not user-facing log content.
 */
async function captureExecStdout(
  provider: RuntimeProvider,
  handle: RuntimeHandle,
  command: string[],
  signal?: AbortSignal,
): Promise<{ exitCode: number; stdout: string }> {
  let stdout = "";
  const result = await provider.exec(handle, {
    command,
    onOutput: (chunk) => {
      if (chunk.stream === "stdout") stdout += chunk.data;
    },
    signal,
    // Captured git plumbing is short-lived and idempotent; remote providers
    // may serve it in one round-trip instead of a streaming exec session.
    buffered: true,
  });
  return { exitCode: result.exitCode, stdout };
}

/**
 * Capture the source HEAD right after clone (`git rev-parse HEAD`), the base for
 * the changes.patch diff. Best-effort: any failure (no git, detached, etc.)
 * returns `undefined` and simply disables the patch artifact.
 */
async function captureBaseSha(
  provider: RuntimeProvider,
  handle: RuntimeHandle,
  signal: AbortSignal,
): Promise<string | undefined> {
  try {
    const { exitCode, stdout } = await captureExecStdout(
      provider,
      handle,
      ["git", "rev-parse", "HEAD"],
      signal,
    );
    const sha = stdout.trim();
    return exitCode === 0 && sha.length > 0 ? sha : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Build the agent's diff against `baseSha` as a unified patch. Runs inside the
 * runtime, so it works for remote sandboxes where the control plane has no repo.
 *
 * `git add -A -N` marks new (untracked) files as intent-to-add so `git diff`
 * includes them, without staging content. The single-ref `git diff <baseSha>`
 * form compares that commit against the *working tree*, so it captures both
 * uncommitted edits and any commits the agent made — push is irrelevant.
 *
 * Both commands carry the workspace-filter exclusions as git pathspecs, so the
 * patch obeys the same rules as artifact collection: agent tooling and
 * dependency trees (node_modules installed by a setup command or by the agent
 * itself) and secret files never enter the diff, even when the cloned repo has
 * no .gitignore. Best-effort: any failure returns `undefined`.
 *
 * The two git invocations run as ONE buffered exec: on a remote provider each
 * exec costs several round-trips, and collection happens on the latency-
 * critical path between "run finished" and "artifacts visible". stderr is
 * silenced on both commands because the buffered contract allows providers to
 * merge stderr into the captured stream, which would corrupt the patch body.
 */
async function buildChangesPatch(
  provider: RuntimeProvider,
  handle: RuntimeHandle,
  baseSha: string,
): Promise<string | undefined> {
  const pathspecs = [".", ...toGitPathspecExcludes()].map(shellQuote).join(" ");
  const script =
    `git add -A -N -- ${pathspecs} 2>/dev/null && ` +
    `git diff ${shellQuote(baseSha)} -- ${pathspecs} 2>/dev/null`;
  try {
    const { exitCode, stdout } = await captureExecStdout(provider, handle, [
      "sh",
      "-c",
      script,
    ]);
    return exitCode === 0 ? stdout : undefined;
  } catch {
    return undefined;
  }
}

/** Single-quote a string for POSIX sh (`'` → `'\''`). */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Destroy the runtime (idempotent) and audit the outcome (§7). */
async function destroyRuntime(
  deps: ExecutorDeps,
  provider: RuntimeProvider,
  handle: RuntimeHandle,
  run: Run,
  now: () => Date,
): Promise<void> {
  let outcome: "success" | "failure" = "success";
  try {
    await provider.destroy(handle);
    // Clear the recorded handle so a surviving ref always means "runtime not
    // confirmed destroyed" — the crash-recovery sweep keys on exactly that.
    setRuntimeRef(deps.db, run.id, null);
  } catch {
    outcome = "failure";
  }
  recordAudit(deps.db, {
    ownerId: run.ownerId,
    actor: run.ownerId,
    action: "runtime.destroyed",
    targetType: "run",
    targetId: run.id,
    outcome,
    now: now(),
  });
}

function requireTemplate(templates: AgentTemplateRegistry, agentType: string) {
  const template = getAgentTemplate(templates, agentType);
  if (!template) {
    throw new PipelineError(
      "UNKNOWN_AGENT_TYPE",
      `No agent template for type: ${agentType}`,
    );
  }
  return template;
}

/** Extract a stable `{ code, message }` for the run's terminal error fields. */
function normalizeError(err: unknown): { code: string; message: string } {
  if (err instanceof AppError) return { code: err.code, message: err.message };
  if (err instanceof PipelineError)
    return { code: err.code, message: err.message };
  if (err instanceof ArtifactCapExceededError) {
    return { code: err.code, message: err.message };
  }
  if (err instanceof Error)
    return { code: "INTERNAL_ERROR", message: err.message };
  return { code: "INTERNAL_ERROR", message: String(err) };
}
