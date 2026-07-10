/**
 * `RuntimeProvider` — the pluggable "where the agent runs" boundary
 * (docs/design/adapter-interfaces.md §2).
 *
 * Adapters are pure I/O: no state machine, no retry, no audit — those are core
 * concerns. The executor and services depend only on this interface, never on a
 * concrete SDK, so swapping providers touches no orchestration/API/schema code.
 *
 * Workspace contract: `create` must provision an EMPTY, run-private workspace
 * directory, and every `exec`/file operation resolves relative to it. The
 * executor clones the source repo into the workspace root (`git clone <url> .`),
 * which fails on a non-empty directory — a provider whose backend starts in a
 * shared or non-empty location (e.g. a sandbox user's home) must create a
 * dedicated per-run directory itself.
 *
 * Errors are normalised: adapters throw a typed provider `AppError`
 * (`PROVIDER_*`) which the core maps into run failure states and the HTTP
 * envelope.
 */

/**
 * Opaque, provider-specific reference to a live (or partially-created) runtime.
 *
 * Must be plain-serializable: the executor persists it on the run as
 * `runtime_ref_json` and reconstructs it verbatim after a restart to drive
 * crash-recovery cleanup (`destroy`). Do not put functions or class instances
 * on it.
 */
export interface RuntimeHandle {
  /** Stable, provider-scoped id (persisted for cleanup across restarts). */
  readonly id: string;
  /** Provider-defined payload: sandbox id / pid / workspace path. */
  readonly raw: unknown;
}

export interface ExecResult {
  readonly exitCode: number;
}

export interface ExecOutputChunk {
  readonly stream: "stdout" | "stderr";
  readonly data: string;
}

export interface ExecOptions {
  /** argv form — never a shell string. `command[0]` is the binary. */
  command: string[];
  /** Working directory; provider-relative to the runtime workspace. */
  cwd?: string;
  /** Extra env vars merged into the runtime process env. */
  env?: Record<string, string>;
  /** Called for each output chunk as it arrives (feeds the log pipeline). */
  onOutput?: (chunk: ExecOutputChunk) => void;
  /** Cooperative cancellation for cancel/timeout; wired down to the backend. */
  signal?: AbortSignal;
  /**
   * Hint that the caller does not need live output: the command is
   * short-lived, safe to re-run on a transient network failure (a remote
   * provider may retry the whole invocation), and its output may be delivered
   * as a single `onOutput` chunk after exit — possibly with stderr merged
   * into stdout, so callers needing a clean stdout must redirect stderr
   * themselves. Remote providers can serve such commands through a cheap
   * one-shot call instead of a streaming session (for Daytona that is ~1
   * round-trip instead of ~5); `signal` may then only be observed between
   * attempts. Providers are free to ignore the hint.
   */
  buffered?: boolean;
}

export interface ListFilesOptions {
  /**
   * Directory basenames to prune during the walk (matched at any depth). A
   * performance hint so providers skip descending into e.g. `node_modules`;
   * the caller still applies the authoritative content filter afterwards.
   */
  excludeDirs?: readonly string[];
}

/**
 * Lifecycle + I/O surface the requirements enumerate (§2.1). Optional
 * capabilities are optional methods; the core checks for presence and
 * falls back or skips.
 */
export interface RuntimeProvider {
  /** Registry key: "local" | "daytona" | … */
  readonly name: string;

  /** Lightweight authenticated check backing `POST /providers/test`. */
  healthCheck(): Promise<{ ok: true; latencyMs: number }>;

  // ── lifecycle ───────────────────────────────────────────────
  /**
   * Provision a runtime for a run, including an empty, run-private workspace
   * directory (see the workspace contract above). Base image is operator
   * config, not per-run.
   */
  create(opts: { runId: string }): Promise<RuntimeHandle>;
  /** Start the runtime; may be a no-op when `create` already starts it. */
  start(h: RuntimeHandle): Promise<void>;
  /** Stop the runtime without destroying it; may be a no-op. */
  stop(h: RuntimeHandle): Promise<void>;
  /** Tear down. Idempotent; safe on partially-created runtimes. */
  destroy(h: RuntimeHandle): Promise<void>;

  // ── execution ───────────────────────────────────────────────
  exec(h: RuntimeHandle, opts: ExecOptions): Promise<ExecResult>;

  // ── file transfer ───────────────────────────────────────────
  /** Write bytes into the runtime workspace (repo clone helper, stub injection). */
  uploadFile(
    h: RuntimeHandle,
    dest: string,
    content: Buffer | string,
  ): Promise<void>;
  /** Read a file out of the runtime (artifact collection before destroy). */
  downloadFile(h: RuntimeHandle, src: string): Promise<Buffer>;
  /**
   * List files (recursive) under a workspace path (artifact discovery).
   *
   * `opts.excludeDirs` names directories to prune *during* the walk (matched by
   * basename at any depth), so huge trees like `node_modules` are never
   * enumerated. It is a performance hint only; the caller still applies the
   * authoritative content filter to the returned paths.
   */
  listFiles(
    h: RuntimeHandle,
    dir: string,
    opts?: ListFilesOptions,
  ): Promise<string[]>;

  // ── optional capability ─────────────────────────────────────
  /** Runtime preview URL for a live port (§2.1). Absent → unsupported. */
  getPreviewUrl?(h: RuntimeHandle, port: number): Promise<string>;

  /**
   * Bulk artifact fetch: archive `paths` (workspace-relative) into a gzipped
   * tar *inside* the runtime and download it in one transfer. Turns the
   * per-file collection cost (one round-trip per directory + per file) into a
   * constant number of calls — the difference between seconds and minutes for
   * a remote provider. Entry names in the archive are workspace-relative.
   *
   * `excludeDirs` prunes directory basenames at any depth (same contract as
   * {@link ListFilesOptions.excludeDirs}); missing `paths` are skipped, not
   * errors. Absent → the caller falls back to `listFiles` + `downloadFile`.
   */
  downloadWorkspaceTar?(
    h: RuntimeHandle,
    opts: {
      paths: readonly string[];
      excludeDirs?: readonly string[];
    },
  ): Promise<Buffer>;
}
