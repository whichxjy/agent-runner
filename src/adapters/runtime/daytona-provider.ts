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

function isTransientNetworkError(err: unknown): boolean {
  if (err instanceof DaytonaNotFoundError) return false;
  // Walk the `cause` chain: undici wraps the socket error in a generic
  // "fetch failed" TypeError whose cause carries the real code.
  for (let cause: unknown = err; cause instanceof Error; cause = cause.cause) {
    if (TRANSIENT_ERROR_PATTERN.test(cause.message)) return true;
  }
  return false;
}

/**
 * Run `fn`, retrying up to RETRY_ATTEMPTS times (linear backoff) when it fails
 * with a transient network error. Only safe for idempotent calls — command
 * starts go through `startSessionCommand` below instead.
 */
async function withRetry<T>(
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (
        attempt >= RETRY_ATTEMPTS ||
        signal?.aborted ||
        !isTransientNetworkError(err)
      ) {
        throw err;
      }
      await sleep(RETRY_BASE_DELAY_MS * attempt);
    }
  }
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
      const sandbox = await withRetry(() => this.daytona.get(sandboxId));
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
      // suffices to prove credentials and reachability.
      await this.daytona.list().next();
    } catch (err) {
      throw toProviderError(err, "health check");
    }
    return { ok: true, latencyMs: Math.round(performance.now() - start) };
  }

  async create(opts: { runId: string }): Promise<RuntimeHandle> {
    try {
      const base = {
        labels: { "agent-runner/run-id": opts.runId },
        // Runs own their lifetime: the executor destroys the sandbox, so
        // disable Daytona's default 15-minute auto-stop.
        autoStopInterval: 0,
      };
      const sandbox = this.image
        ? await this.daytona.create({ ...base, image: this.image })
        : await this.daytona.create(base);
      this.sandboxes.set(sandbox.id, sandbox);
      // Empty, run-private workspace: the executor clones into its root.
      const homeDir = await sandbox.getUserHomeDir();
      const workspacePath = posix.join(
        homeDir ?? ".",
        "agent-runner",
        opts.runId,
      );
      await sandbox.fs.createFolder(workspacePath, "755");
      const raw: DaytonaRuntimeRaw = { sandboxId: sandbox.id, workspacePath };
      return { id: sandbox.id, raw };
    } catch (err) {
      throw toProviderError(err, "sandbox create");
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
      sandbox = await this.daytona.get(sandboxId);
    } catch (err) {
      if (err instanceof DaytonaNotFoundError) return;
      throw toProviderError(err, `sandbox lookup (${sandboxId})`);
    }
    try {
      await this.daytona.delete(sandbox);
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
          const session = await sandbox.process.getSession(sessionId);
          const existing = session.commands[0];
          if (existing) return existing.id;
        }
        const started = await sandbox.process.executeSessionCommand(sessionId, {
          command,
          runAsync: true,
        });
        return started.cmdId;
      } catch (err) {
        if (
          attempt >= RETRY_ATTEMPTS ||
          signal?.aborted ||
          !isTransientNetworkError(err)
        ) {
          throw err;
        }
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
    const sessionId = `exec-${randomUUID()}`;
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      // Deleting the session terminates the running command and closes the
      // log stream; destroy() handles the sandbox itself.
      void sandbox.process.deleteSession(sessionId).catch(() => undefined);
    };

    try {
      await withRetry(
        () => sandbox.process.createSession(sessionId),
        opts.signal,
      );
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      const cmdId = await this.startSessionCommand(
        sandbox,
        sessionId,
        buildShellCommand(daytonaRaw(h).workspacePath, opts),
        opts.signal,
      );

      // Streams until the command finishes (or the session is deleted). A
      // transient drop mid-stream degrades to the exit-code poll below (the
      // log tail is lost) rather than failing a command that is still running
      // — re-opening the stream would replay it from the start.
      try {
        await sandbox.process.getSessionCommandLogs(
          sessionId,
          cmdId,
          (chunk) => opts.onOutput?.({ stream: "stdout", data: chunk }),
          (chunk) => opts.onOutput?.({ stream: "stderr", data: chunk }),
        );
      } catch (err) {
        if (!isTransientNetworkError(err)) throw err;
        opts.onOutput?.({
          stream: "stderr",
          data: "[agent-runner] log stream disconnected; waiting for the command to finish.\n",
        });
      }

      if (aborted || opts.signal?.aborted) {
        return { exitCode: ABORTED_EXIT_CODE };
      }

      // The stream can close a beat before the exit code is recorded — poll
      // briefly rather than failing a finished command.
      for (;;) {
        const command = await withRetry(
          () => sandbox.process.getSessionCommand(sessionId, cmdId),
          opts.signal,
        );
        if (typeof command.exitCode === "number") {
          return { exitCode: command.exitCode };
        }
        if (aborted || opts.signal?.aborted) {
          return { exitCode: ABORTED_EXIT_CODE };
        }
        await sleep(EXIT_CODE_POLL_MS);
      }
    } catch (err) {
      if (aborted || opts.signal?.aborted) {
        // Session teardown races the stream/poll calls; the run was cancelled.
        return { exitCode: ABORTED_EXIT_CODE };
      }
      throw toProviderError(err, "exec");
    } finally {
      opts.signal?.removeEventListener("abort", onAbort);
      await sandbox.process.deleteSession(sessionId).catch(() => undefined);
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
        await sandbox.fs.createFolder(parent, "755");
      } catch {
        // Deliberately ignored; uploadFile is the authoritative failure point.
      }
    }
    try {
      await sandbox.fs.uploadFile(bytes, target);
    } catch (err) {
      throw toProviderError(err, `upload of "${dest}"`);
    }
  }

  async downloadFile(h: RuntimeHandle, src: string): Promise<Buffer> {
    const sandbox = await this.sandbox(h);
    try {
      return await sandbox.fs.downloadFile(
        resolveWithin(daytonaRaw(h).workspacePath, src),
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
    const result = await this.exec(h, { command });
    if (result.exitCode !== 0 && result.exitCode !== 1) {
      throw new ProviderError(
        `Daytona workspace archive failed: tar exited with ${result.exitCode}.`,
        "daytona",
      );
    }
    const sandbox = await this.sandbox(h);
    try {
      // Raw SDK download: the archive is deliberately outside the workspace,
      // so the workspace-scoped downloadFile guard must not apply.
      return await withRetry(() => sandbox.fs.downloadFile(archivePath));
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
      const entries = await sandbox.fs.listFiles(
        resolveWithin(workspacePath, relDir),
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
      const link = await sandbox.getPreviewLink(port);
      return link.url;
    } catch (err) {
      throw toProviderError(err, `preview link for port ${port}`);
    }
  }
}
