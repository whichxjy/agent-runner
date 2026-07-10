import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { Daytona, DaytonaNotFoundError } from "@daytona/sdk";
import type { Sandbox } from "@daytona/sdk";
import { ProviderError } from "../../core/errors.js";
import type {
  ExecOptions,
  ExecResult,
  ListFilesOptions,
  RuntimeHandle,
  RuntimeProvider,
} from "./provider.js";

/**
 * `DaytonaProvider` — real remote runtime on Daytona sandboxes
 * (docs/design/adapter-interfaces.md §2.2,
 * docs/decisions/runtime-provider-selection.md).
 *
 * The handle's `raw` carries the sandbox id plus the per-run workspace path;
 * every operation re-resolves the SDK `Sandbox` object from it (cached
 * in-memory), so a handle revived from `runtime_ref_json` after a restart
 * still drives crash-recovery `destroy`.
 *
 * The executor assumes the workspace root is an empty, run-private directory
 * (`git clone <url> .`), but a Daytona sandbox's default directory is the
 * user's non-empty home — so `create` provisions a dedicated
 * `agent-runner/<runId>` workspace and all exec/file operations resolve
 * against it.
 *
 * `exec` uses the session API rather than the one-shot `executeCommand` so that
 * output streams into the log pipeline while the command runs and cancellation
 * (abort → delete session) can interrupt a long-running agent.
 */

export interface DaytonaProviderOptions {
  readonly apiKey: string;
  /** Optional operator-configured base image; default Daytona snapshot otherwise. */
  readonly image?: string;
}

/** The `raw` payload of a Daytona runtime handle (plain-serializable). */
interface DaytonaRuntimeRaw {
  readonly sandboxId: string;
  /** Per-run workspace directory inside the sandbox (sandbox-absolute when
   *  the SDK reports a user root dir, sandbox-relative otherwise). */
  readonly workspacePath: string;
}

/** Exit code reported when an exec is cancelled (mirrors LocalProvider's SIGTERM path). */
const ABORTED_EXIT_CODE = 143;

/** Poll interval while waiting for a session command's exit code. */
const EXIT_CODE_POLL_MS = 500;

/** Poll interval of the stall watchdog while the log stream is open. */
const STREAM_WATCH_POLL_MS = 5_000;

/** How long a still-open stream may flush after the command's exit code is known. */
const STREAM_FLUSH_GRACE_MS = 5_000;

/**
 * Wall-clock guard for a single SDK request. The SDK's axios instance sets a
 * 24-hour timeout, so a silently stalled connection (observed through a local
 * HTTP proxy: the request neither completes nor errors) would otherwise block
 * the run pipeline indefinitely — the run sits in `provisioning` and the
 * executor's cleanup never runs. Timed-out requests are abandoned, not
 * aborted; callers retry with a fresh request, which is safe because every
 * wrapped call is idempotent (command starts go through
 * `startSessionCommand`'s adopt-on-retry protocol instead).
 */
const REQUEST_TIMEOUT_MS = 30_000;
/** Allowance for calls that move file contents or provision a sandbox. */
const SLOW_REQUEST_TIMEOUT_MS = 180_000;

class RequestTimeoutError extends Error {
  constructor(what: string, ms: number) {
    super(`Daytona request timed out after ${ms}ms: ${what}`);
    this.name = "RequestTimeoutError";
  }
}

async function withTimeout<T>(
  what: string,
  ms: number,
  fn: () => Promise<T>,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new RequestTimeoutError(what, ms)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sandboxes are normally destroyed by the executor, but when the control
 * plane dies mid-run (crash, killed demo process with a throwaway DB) the
 * recorded handle is lost and the sandbox would run — and bill — forever.
 * Auto-stop after this much inactivity is the leak backstop. It is set well
 * above the default 1-hour run timeout; an agent quiet for longer than this
 * mid-exec would have its sandbox stopped and the run failed, a trade-off
 * accepted to bound the cost of orphans.
 */
const AUTO_STOP_MINUTES = 120;

/** Sandbox label carrying the owning run's id (crash cleanup + reclaim). */
const RUN_ID_LABEL = "agent-runner/run-id";

/**
 * SDK-side allowance (seconds) for a sandbox to be created AND started. The
 * SDK default is 60s, which Daytona intermittently exceeds — observed failing
 * two runs in a row at provisioning while a create moments later took ~1.5s.
 */
const CREATE_TIMEOUT_SECONDS = 180;

function daytonaRaw(h: RuntimeHandle): DaytonaRuntimeRaw {
  const raw = h.raw as Partial<DaytonaRuntimeRaw> | undefined;
  if (
    !raw ||
    typeof raw.sandboxId !== "string" ||
    typeof raw.workspacePath !== "string"
  ) {
    throw new ProviderError("Malformed Daytona runtime handle.", "daytona");
  }
  return { sandboxId: raw.sandboxId, workspacePath: raw.workspacePath };
}

/**
 * Resolve a workspace-relative path, refusing any path that escapes the
 * workspace (mirrors LocalProvider's traversal guard).
 */
function resolveWithin(workspacePath: string, relPath: string): string {
  const target = posix.normalize(posix.join(workspacePath, relPath));
  if (target !== workspacePath && !target.startsWith(workspacePath + "/")) {
    throw new ProviderError(
      `Path escapes the runtime workspace: ${relPath}`,
      "daytona",
    );
  }
  return target;
}

/** Single-quote a string for POSIX sh (`'` → `'\''`). */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * Session commands take a single shell string, so compose cwd/env/argv into
 * one safely-quoted command line rooted at the run's workspace. stdin is
 * redirected from /dev/null: nothing ever feeds it, and stdin-aware CLIs
 * (e.g. claude-code) otherwise wait on the session's open stdin before
 * proceeding.
 */
function buildShellCommand(workspacePath: string, opts: ExecOptions): string {
  const parts: string[] = [];
  const cwd = opts.cwd ? resolveWithin(workspacePath, opts.cwd) : workspacePath;
  parts.push(`cd ${shellQuote(cwd)}`);
  const argv = opts.command.map(shellQuote).join(" ");
  const env = Object.entries(opts.env ?? {})
    .map(([k, v]) => `${k}=${shellQuote(v)}`)
    .join(" ");
  parts.push(`${env ? `env ${env} ${argv}` : argv} < /dev/null`);
  return parts.join(" && ");
}

function toProviderError(err: unknown, operation: string): ProviderError {
  if (err instanceof ProviderError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new ProviderError(
    `Daytona ${operation} failed: ${message}`,
    "daytona",
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Retry policy for transient network failures against the Daytona API. */
const RETRY_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 500;

/**
 * Error signatures of transient network failures (connection reset, TLS
 * handshake cut short, DNS hiccup, …) that are worth retrying. Anything else
 * (auth errors, 4xx, not-found) is surfaced immediately.
 */
const TRANSIENT_ERROR_PATTERN =
  /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|socket disconnected|socket hang up|other side closed|fetch failed|network/i;

/**
 * Failures that provably occur before the request is sent (DNS, refused
 * connection, TLS handshake cut short). Unlike the transient pattern below,
 * these are safe to retry even for non-idempotent calls: the server cannot
 * have acted on a request that never went out.
 */
const PRE_CONNECTION_ERROR_PATTERN =
  /ECONNREFUSED|EAI_AGAIN|ENOTFOUND|before secure TLS connection was established/i;

function isPreConnectionError(err: unknown): boolean {
  for (let cause: unknown = err; cause instanceof Error; cause = cause.cause) {
    if (PRE_CONNECTION_ERROR_PATTERN.test(cause.message)) return true;
  }
  return false;
}

function isTransientNetworkError(err: unknown): boolean {
  if (err instanceof DaytonaNotFoundError) return false;
  // A request that hit our wall-clock guard is by definition a stalled
  // connection — retry it like any other transient network failure.
  if (err instanceof RequestTimeoutError) return true;
  // Walk the `cause` chain: undici wraps the socket error in a generic
  // "fetch failed" TypeError whose cause carries the real code.
  for (let cause: unknown = err; cause instanceof Error; cause = cause.cause) {
    if (TRANSIENT_ERROR_PATTERN.test(cause.message)) return true;
  }
  return false;
}

/**
 * A retry that would otherwise be invisible: a stalled request silently eats
 * its whole timeout, which from the outside looks like "the run is stuck".
 * Logged to the server console — the provider has no run-log handle.
 */
function warnRetry(what: string, attempt: number, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  console.warn(
    `[daytona] ${what} failed (attempt ${attempt}/${RETRY_ATTEMPTS}), retrying: ${message}`,
  );
}

/**
 * Run `fn`, retrying up to RETRY_ATTEMPTS times (linear backoff) when it fails
 * with a transient network error. Only safe for idempotent calls — command
 * starts go through `startSessionCommand` below instead.
 */
async function withRetry<T>(
  what: string,
  fn: (attempt: number) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (
        attempt >= RETRY_ATTEMPTS ||
        signal?.aborted ||
        !isTransientNetworkError(err)
      ) {
        throw err;
      }
      warnRetry(what, attempt, err);
      await sleep(RETRY_BASE_DELAY_MS * attempt);
    }
  }
}

/**
 * The standard guard for one idempotent SDK request: wall-clock timeout
 * (stalled connections surface as {@link RequestTimeoutError}) plus transient
 * retry. Non-idempotent calls (`daytona.create`, command starts) must NOT go
 * through this — see their call sites.
 *
 * `firstAttemptTimeoutMs` tiers the guard: attempt 1 gets the tight budget,
 * retries get the full `timeoutMs`. For calls that are *usually* fast but
 * *may* legitimately be slow (one-shot execs), this recovers from a stalled
 * connection in seconds instead of waiting out the slow allowance, at the
 * cost of re-running one legitimately-slow call.
 */
function rpc<T>(
  what: string,
  fn: () => Promise<T>,
  opts?: {
    timeoutMs?: number;
    firstAttemptTimeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<T> {
  const timeoutMs = opts?.timeoutMs ?? REQUEST_TIMEOUT_MS;
  return withRetry(
    what,
    (attempt) =>
      withTimeout(
        what,
        attempt === 1 ? (opts?.firstAttemptTimeoutMs ?? timeoutMs) : timeoutMs,
        fn,
      ),
    opts?.signal,
  );
}

export class DaytonaProvider implements RuntimeProvider {
  readonly name = "daytona";

  private readonly daytona: Daytona;
  private readonly image?: string;
  /** In-memory cache only; cold lookups go through `daytona.get`. */
  private readonly sandboxes = new Map<string, Sandbox>();

  constructor(options: DaytonaProviderOptions) {
    this.daytona = new Daytona({ apiKey: options.apiKey });
    this.image = options.image;
  }

  private async sandbox(h: RuntimeHandle): Promise<Sandbox> {
    const { sandboxId } = daytonaRaw(h);
    const cached = this.sandboxes.get(sandboxId);
    if (cached) return cached;
    try {
      const sandbox = await rpc(`sandbox lookup (${sandboxId})`, () =>
        this.daytona.get(sandboxId),
      );
      this.sandboxes.set(sandboxId, sandbox);
      return sandbox;
    } catch (err) {
      throw toProviderError(err, `sandbox lookup (${sandboxId})`);
    }
  }

  async healthCheck(): Promise<{ ok: true; latencyMs: number }> {
    const start = performance.now();
    try {
      // Authenticated list call, timed (adapter-interfaces §2.2). One page
      // suffices to prove credentials and reachability. Timeout without retry:
      // a health check should report a stalled connection, not paper over it.
      await withTimeout("health check", REQUEST_TIMEOUT_MS, () =>
        this.daytona.list().next(),
      );
    } catch (err) {
      throw toProviderError(err, "health check");
    }
    return { ok: true, latencyMs: Math.round(performance.now() - start) };
  }

  async create(opts: { runId: string }): Promise<RuntimeHandle> {
    try {
      const base = {
        labels: { [RUN_ID_LABEL]: opts.runId },
        // Runs own their lifetime: the executor destroys the sandbox.
        // Auto-stop stays on as the orphan backstop (see AUTO_STOP_MINUTES).
        autoStopInterval: AUTO_STOP_MINUTES,
      };
      // The SDK waits for the sandbox to start with a default 60s budget,
      // which Daytona intermittently exceeds (observed twice in a row in
      // production); pass the wider allowance so a slow-but-healthy create
      // does not fail the run. The wall-clock guard sits slightly above it so
      // the SDK's own, more informative timeout error wins for genuinely slow
      // creates and the guard only catches fully stalled connections.
      const createOptions = { timeout: CREATE_TIMEOUT_SECONDS };
      // Create is not idempotent, so no blanket transient retry: a retried
      // create whose first request landed late would leak a second sandbox.
      // Only pre-connection failures are retried (nothing was sent), and a
      // stalled create fails the run — reclaimSandbox below (plus the label +
      // auto-stop backstop) bounds the orphan's cost in the
      // request-landed-late case.
      let sandbox: Sandbox;
      for (let attempt = 1; ; attempt++) {
        try {
          sandbox = await withTimeout(
            "sandbox create",
            (CREATE_TIMEOUT_SECONDS + 15) * 1000,
            () =>
              this.image
                ? this.daytona.create(
                    { ...base, image: this.image },
                    createOptions,
                  )
                : this.daytona.create(base, createOptions),
          );
          break;
        } catch (err) {
          if (attempt >= RETRY_ATTEMPTS || !isPreConnectionError(err)) {
            throw err;
          }
          warnRetry("sandbox create", attempt, err);
          await sleep(RETRY_BASE_DELAY_MS * attempt);
        }
      }
      this.sandboxes.set(sandbox.id, sandbox);
      // Empty, run-private workspace: the executor clones into its root.
      const homeDir = await rpc("user home dir lookup", () =>
        sandbox.getUserHomeDir(),
      );
      const workspacePath = posix.join(
        homeDir ?? ".",
        "agent-runner",
        opts.runId,
      );
      await rpc("workspace folder create", () =>
        sandbox.fs.createFolder(workspacePath, "755"),
      );
      const raw: DaytonaRuntimeRaw = { sandboxId: sandbox.id, workspacePath };
      return { id: sandbox.id, raw };
    } catch (err) {
      // The sandbox may exist even though create failed (the request landed
      // but the SDK gave up waiting, or a post-create step failed) — the
      // executor never gets a handle to destroy, so reclaim it by label here.
      await this.reclaimSandbox(opts.runId);
      throw toProviderError(err, "sandbox create");
    }
  }

  /**
   * Best-effort deletion of any sandbox carrying this run's label, for create
   * failures where no handle ever reached the executor. Failures are only
   * logged: the caller is already on an error path, and the auto-stop
   * interval still bounds a sandbox this pass could not reach.
   */
  private async reclaimSandbox(runId: string): Promise<void> {
    try {
      // One wall-clock guard around the whole pass: this runs on an error
      // path the run pipeline is waiting on, so a stalled list/delete must
      // be abandoned, not waited out.
      await withTimeout(
        "orphan sandbox reclaim",
        REQUEST_TIMEOUT_MS,
        async () => {
          const found = this.daytona.list({
            labels: { [RUN_ID_LABEL]: runId },
          });
          for await (const sandbox of found) {
            await this.daytona.delete(sandbox);
            console.warn(
              `[daytona] reclaimed orphan sandbox ${sandbox.id} after failed create of run ${runId}`,
            );
          }
        },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(
        `[daytona] orphan sandbox reclaim for run ${runId} failed (auto-stop still bounds it): ${message}`,
      );
    }
  }

  // Daytona sandboxes start on create (plan resolved decision: no-op here).
  async start(_h: RuntimeHandle): Promise<void> {}
  async stop(_h: RuntimeHandle): Promise<void> {}

  /** Idempotent: a sandbox that is already gone counts as destroyed. */
  async destroy(h: RuntimeHandle): Promise<void> {
    const { sandboxId } = daytonaRaw(h);
    this.sandboxes.delete(sandboxId);
    let sandbox: Sandbox;
    try {
      sandbox = await rpc(`sandbox lookup (${sandboxId})`, () =>
        this.daytona.get(sandboxId),
      );
    } catch (err) {
      if (err instanceof DaytonaNotFoundError) return;
      throw toProviderError(err, `sandbox lookup (${sandboxId})`);
    }
    try {
      await rpc("sandbox delete", () => this.daytona.delete(sandbox));
    } catch (err) {
      if (err instanceof DaytonaNotFoundError) return;
      throw toProviderError(err, "sandbox delete");
    }
  }

  /**
   * Start a session command, retrying transient network failures. A plain
   * retry could run the command twice (the request may have reached the
   * sandbox before the connection dropped), so each retry first checks the
   * exec-private session for an already-started command and adopts it.
   */
  private async startSessionCommand(
    sandbox: Sandbox,
    sessionId: string,
    command: string,
    signal?: AbortSignal,
  ): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      try {
        if (attempt > 1) {
          const session = await withTimeout(
            "session lookup",
            REQUEST_TIMEOUT_MS,
            () => sandbox.process.getSession(sessionId),
          );
          const existing = session.commands[0];
          if (existing) return existing.id;
        }
        const started = await withTimeout(
          "session command start",
          REQUEST_TIMEOUT_MS,
          () =>
            sandbox.process.executeSessionCommand(sessionId, {
              command,
              runAsync: true,
            }),
        );
        return started.cmdId;
      } catch (err) {
        if (
          attempt >= RETRY_ATTEMPTS ||
          signal?.aborted ||
          !isTransientNetworkError(err)
        ) {
          throw err;
        }
        warnRetry("session command start", attempt, err);
        await sleep(RETRY_BASE_DELAY_MS * attempt);
      }
    }
  }

  async exec(h: RuntimeHandle, opts: ExecOptions): Promise<ExecResult> {
    if (!opts.command[0]) {
      throw new ProviderError("exec requires a non-empty command.", "daytona");
    }
    if (opts.signal?.aborted) return { exitCode: ABORTED_EXIT_CODE };

    const sandbox = await this.sandbox(h);
    if (opts.buffered) return this.execOneShot(sandbox, h, opts);
    const sessionId = `exec-${randomUUID()}`;
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      // Deleting the session terminates the running command and closes the
      // log stream; destroy() handles the sandbox itself.
      void withTimeout("session delete", REQUEST_TIMEOUT_MS, () =>
        sandbox.process.deleteSession(sessionId),
      ).catch(() => undefined);
    };

    try {
      await rpc(
        "session create",
        () => sandbox.process.createSession(sessionId),
        {
          signal: opts.signal,
        },
      );
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      const cmdId = await this.startSessionCommand(
        sandbox,
        sessionId,
        buildShellCommand(daytonaRaw(h).workspacePath, opts),
        opts.signal,
      );

      // Streams until the command finishes (or the session is deleted). A
      // transient drop mid-stream degrades to the exit-code poll (the log
      // tail is lost) rather than failing a command that is still running —
      // re-opening the stream would replay it from the start. The stream is
      // legitimately long-lived, so it cannot carry the fixed request
      // timeout; the exit-code loop below doubles as its stall watchdog.
      // Mutated from the stream's continuations; a plain local would let TS
      // narrow it across awaits without seeing those reassignments.
      const stream = { open: true, error: undefined as Error | undefined };
      const streaming = sandbox.process
        .getSessionCommandLogs(
          sessionId,
          cmdId,
          (chunk) => opts.onOutput?.({ stream: "stdout", data: chunk }),
          (chunk) => opts.onOutput?.({ stream: "stderr", data: chunk }),
        )
        .catch((err: unknown) => {
          if (isTransientNetworkError(err)) {
            opts.onOutput?.({
              stream: "stderr",
              data: "[agent-runner] log stream disconnected; waiting for the command to finish.\n",
            });
          } else {
            stream.error = err instanceof Error ? err : new Error(String(err));
          }
        })
        .finally(() => {
          stream.open = false;
        });
      // A function (not an inline check): flow analysis would otherwise
      // narrow `stream.error` to `undefined` for the rest of the loop body,
      // blind to the stream continuation's reassignment.
      const rethrowStreamError = () => {
        if (stream.error) throw stream.error;
      };

      // Single wait loop: a slow exit-code poll while the stream is open (the
      // stall watchdog — a stream whose command has finished but that never
      // closes has silently stalled), converging to the fast poll once the
      // stream ends, since the exit code can trail the stream by a beat.
      for (;;) {
        rethrowStreamError();
        if (aborted || opts.signal?.aborted) {
          return { exitCode: ABORTED_EXIT_CODE };
        }
        const command = await rpc(
          "session command status",
          () => sandbox.process.getSessionCommand(sessionId, cmdId),
          { signal: opts.signal },
        );
        if (typeof command.exitCode === "number") {
          if (stream.open) {
            // Command settled but the stream is still open: let a live stream
            // flush its tail, then abandon a stalled one.
            await Promise.race([streaming, sleep(STREAM_FLUSH_GRACE_MS)]);
          }
          rethrowStreamError();
          return { exitCode: command.exitCode };
        }
        await Promise.race([
          streaming,
          sleep(stream.open ? STREAM_WATCH_POLL_MS : EXIT_CODE_POLL_MS),
        ]);
      }
    } catch (err) {
      if (aborted || opts.signal?.aborted) {
        // Session teardown races the stream/poll calls; the run was cancelled.
        return { exitCode: ABORTED_EXIT_CODE };
      }
      throw toProviderError(err, "exec");
    } finally {
      opts.signal?.removeEventListener("abort", onAbort);
      await withTimeout("session delete", REQUEST_TIMEOUT_MS, () =>
        sandbox.process.deleteSession(sessionId),
      ).catch(() => undefined);
    }
  }

  /**
   * Buffered fast path (ExecOptions.buffered): the SDK's one-shot
   * `executeCommand` is a single toolbox round-trip, where the session flow
   * above costs five (create session, start command, exit-code poll, log
   * stream, delete session) — measured ~2s vs ~5-6s per command. The request
   * spans the command's whole runtime, so retries carry the slow timeout —
   * but the first attempt gets the tight one: buffered commands are usually
   * seconds, and a stalled connection (the observed proxy failure mode, seen
   * eating the full 180s allowance in production) should cost ~30s, not
   * 180s. A legitimately >30s command is killed once and re-run with the
   * slow allowance; both the timeout-kill and the retry's re-run are what
   * the `buffered` contract declares safe. The toolbox reports one combined
   * output with no
   * stdout/stderr split, surfaced as a single stdout chunk (also part of the
   * contract).
   */
  private async execOneShot(
    sandbox: Sandbox,
    h: RuntimeHandle,
    opts: ExecOptions,
  ): Promise<ExecResult> {
    try {
      const response = await rpc(
        "one-shot exec",
        () =>
          sandbox.process.executeCommand(
            buildShellCommand(daytonaRaw(h).workspacePath, opts),
          ),
        {
          timeoutMs: SLOW_REQUEST_TIMEOUT_MS,
          firstAttemptTimeoutMs: REQUEST_TIMEOUT_MS,
          signal: opts.signal,
        },
      );
      if (response.result) {
        opts.onOutput?.({ stream: "stdout", data: response.result });
      }
      return { exitCode: response.exitCode };
    } catch (err) {
      if (opts.signal?.aborted) return { exitCode: ABORTED_EXIT_CODE };
      throw toProviderError(err, "exec");
    }
  }

  async uploadFile(
    h: RuntimeHandle,
    dest: string,
    content: Buffer | string,
  ): Promise<void> {
    const sandbox = await this.sandbox(h);
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const { workspacePath } = daytonaRaw(h);
    const target = resolveWithin(workspacePath, dest);
    // Ensure the parent directory exists for nested destinations (e.g. the
    // stub injected under AGENT_TOOLING_DIR), mirroring LocalProvider's
    // recursive mkdir. Best-effort: if the directory already exists (the SDK
    // does not document idempotency) the upload below still succeeds, and a
    // real problem (permissions, dead sandbox) surfaces there with context.
    const parent = posix.dirname(target);
    if (parent !== workspacePath) {
      try {
        await withTimeout("parent folder create", REQUEST_TIMEOUT_MS, () =>
          sandbox.fs.createFolder(parent, "755"),
        );
      } catch {
        // Deliberately ignored; uploadFile is the authoritative failure point.
      }
    }
    try {
      // Tiered like execOneShot: transfers are usually small and fast, and a
      // stalled proxy connection should cost ~30s, not the big-file
      // allowance; a legitimately slow transfer is killed once and retried
      // with the full budget (uploads/downloads are idempotent).
      await rpc(
        `upload of "${dest}"`,
        () => sandbox.fs.uploadFile(bytes, target),
        {
          timeoutMs: SLOW_REQUEST_TIMEOUT_MS,
          firstAttemptTimeoutMs: REQUEST_TIMEOUT_MS,
        },
      );
    } catch (err) {
      throw toProviderError(err, `upload of "${dest}"`);
    }
  }

  async downloadFile(h: RuntimeHandle, src: string): Promise<Buffer> {
    const sandbox = await this.sandbox(h);
    try {
      const target = resolveWithin(daytonaRaw(h).workspacePath, src);
      // Tiered like uploadFile: stall recovery in ~30s, retries carry the
      // big-file allowance.
      return await rpc(
        `download of "${src}"`,
        () => sandbox.fs.downloadFile(target),
        {
          timeoutMs: SLOW_REQUEST_TIMEOUT_MS,
          firstAttemptTimeoutMs: REQUEST_TIMEOUT_MS,
        },
      );
    } catch (err) {
      throw toProviderError(err, `download of "${src}"`);
    }
  }

  /**
   * Bulk artifact fetch (provider.ts optional capability): one in-sandbox
   * `tar` exec plus one download, instead of a round-trip per directory and
   * per file — for a 30-file workspace that is the difference between ~2 API
   * calls and ~50.
   *
   * The archive is written *next to* the workspace directory (sibling path),
   * never inside it, so it cannot include itself; it is not cleaned up because
   * the sandbox is destroyed right after collection. `--ignore-failed-read`
   * makes missing explicit paths non-fatal (matching listFiles' "missing dir
   * → no artifacts"), which also makes tar's warning exit code 1 acceptable.
   */
  async downloadWorkspaceTar(
    h: RuntimeHandle,
    opts: { paths: readonly string[]; excludeDirs?: readonly string[] },
  ): Promise<Buffer> {
    const { workspacePath } = daytonaRaw(h);
    const archivePath = `${workspacePath}.artifacts.tgz`;
    const command = [
      "tar",
      "-czf",
      archivePath,
      "--ignore-failed-read",
      ...(opts.excludeDirs ?? []).map((dir) => `--exclude=${dir}`),
      "--",
      ...opts.paths,
    ];
    // No signal: collection runs after cancel/timeout too (run-lifecycle §3.4).
    // Buffered: tar is idempotent and needs no live output, so it takes the
    // one-shot path instead of a full exec session.
    const result = await this.exec(h, { command, buffered: true });
    if (result.exitCode !== 0 && result.exitCode !== 1) {
      throw new ProviderError(
        `Daytona workspace archive failed: tar exited with ${result.exitCode}.`,
        "daytona",
      );
    }
    const sandbox = await this.sandbox(h);
    try {
      // Raw SDK download: the archive is deliberately outside the workspace,
      // so the workspace-scoped downloadFile guard must not apply. Tiered
      // timeout: the archive is usually tiny, and this sits on the
      // latency-critical "run finished → artifacts visible" path — a stalled
      // connection here was observed eating the full 180s allowance.
      return await rpc(
        "download of workspace archive",
        () => sandbox.fs.downloadFile(archivePath),
        {
          timeoutMs: SLOW_REQUEST_TIMEOUT_MS,
          firstAttemptTimeoutMs: REQUEST_TIMEOUT_MS,
        },
      );
    } catch (err) {
      throw toProviderError(err, `download of workspace archive`);
    }
  }

  /** Recursively list files (not directories) under `dir`, workspace-relative. */
  async listFiles(
    h: RuntimeHandle,
    dir: string,
    opts?: ListFilesOptions,
  ): Promise<string[]> {
    const sandbox = await this.sandbox(h);
    const { workspacePath } = daytonaRaw(h);
    const excludeDirs = new Set(opts?.excludeDirs ?? []);
    const out: string[] = [];
    const walk = async (relDir: string): Promise<void> => {
      const target = resolveWithin(workspacePath, relDir);
      const entries = await rpc(`file listing under "${relDir}"`, () =>
        sandbox.fs.listFiles(target),
      );
      for (const entry of entries) {
        const relPath = posix.join(relDir, entry.name);
        if (entry.isDir) {
          if (excludeDirs.has(entry.name)) continue;
          await walk(relPath);
        } else out.push(relPath);
      }
    };
    try {
      await walk(dir);
    } catch (err) {
      // A missing directory is "no artifacts", matching LocalProvider.
      if (err instanceof DaytonaNotFoundError) return [];
      throw toProviderError(err, `file listing under "${dir}"`);
    }
    out.sort();
    return out;
  }

  async getPreviewUrl(h: RuntimeHandle, port: number): Promise<string> {
    const sandbox = await this.sandbox(h);
    try {
      const link = await rpc(`preview link for port ${port}`, () =>
        sandbox.getPreviewLink(port),
      );
      return link.url;
    } catch (err) {
      throw toProviderError(err, `preview link for port ${port}`);
    }
  }
}
