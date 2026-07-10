# Adapter Interfaces

Status: **accepted** (2026-07)

The two pluggable I/O boundaries: `RuntimeProvider` (where the agent runs) and `DeployAdapter` (where artifacts are published). All business logic stays in the core layer; adapters are pure I/O (`§2.1`, `§5`). This doc defines the contracts, the local and cloud implementations, and how to add a new one.

## 1. Design principles

- **Thin adapters.** Each method maps as directly as possible onto a backend call. No state machine, no retry policy, no audit — those are core concerns.
- **Provider-agnostic core.** The executor and services depend only on these interfaces, never on a concrete SDK. Swapping providers touches no orchestration, API, or schema code (per [runtime-provider-selection.md](../decisions/runtime-provider-selection.md)).
- **Capabilities are explicit.** Optional capabilities (e.g. runtime preview, native file transfer) are represented as optional methods; the core checks for presence and falls back or skips.
- **Errors are normalised.** Adapters throw a typed `ProviderError` / `DeployError` carrying a machine code; the core maps these into run/ deployment failure states and the HTTP envelope ([security-and-observability.md](security-and-observability.md) §5).

## 2. `RuntimeProvider`

Covers the lifecycle and I/O the requirements enumerate (`§2.1`).

```ts
interface RuntimeHandle {
  /** Opaque, provider-specific reference persisted on the run
   *  (runtime_ref_json) so cleanup works across restarts. */
  readonly id: string;
  readonly raw: unknown; // sandbox id / pid / workspace path, provider-defined
}

interface ExecResult {
  exitCode: number;
}

interface ExecOptions {
  /** argv form — never a shell string. command[0] is the binary. */
  command: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** Called for each output chunk as it arrives (streaming). */
  onOutput?: (chunk: { stream: 'stdout' | 'stderr'; data: string }) => void;
  /** Cooperative cancellation (cancel/timeout). */
  signal?: AbortSignal;
  /** Hint: no live output needed; command is short-lived and safe to re-run
   *  on a transient failure. Remote providers may use a cheap one-shot call
   *  (single round-trip) instead of a streaming session and deliver output as
   *  one stdout chunk (stderr possibly merged in). Ignorable. */
  buffered?: boolean;
}

interface ListFilesOptions {
  /** Directory basenames to prune during the walk (matched at any depth).
   *  A performance hint so providers skip descending into e.g. node_modules;
   *  the caller still applies the authoritative content filter afterwards. */
  excludeDirs?: readonly string[];
}

interface RuntimeProvider {
  readonly name: string; // "local" | "daytona" | …

  /** Lightweight authenticated check for POST /providers/test. */
  healthCheck(): Promise<{ ok: true; latencyMs: number }>;

  // ── lifecycle ─────────────────────────────────────────────
  create(opts: {
    runId: string;
    /** provider-level base image is operator config, not passed per-run (§3.3) */
  }): Promise<RuntimeHandle>;
  start(h: RuntimeHandle): Promise<void>;   // may be a no-op if create() starts it
  stop(h: RuntimeHandle): Promise<void>;
  destroy(h: RuntimeHandle): Promise<void>; // idempotent; safe on partially-created runtimes

  // ── execution ─────────────────────────────────────────────
  exec(h: RuntimeHandle, opts: ExecOptions): Promise<ExecResult>;

  // ── file transfer ─────────────────────────────────────────
  /** Write a file/bytes into the runtime workspace (repo clone helper, stub injection). */
  uploadFile(h: RuntimeHandle, dest: string, content: Buffer | string): Promise<void>;
  /** Read a file out of the runtime (artifact collection before destroy). */
  downloadFile(h: RuntimeHandle, src: string): Promise<Buffer>;
  /** List files (recursive) under a workspace path (artifact discovery). */
  listFiles(h: RuntimeHandle, dir: string, opts?: ListFilesOptions): Promise<string[]>;

  // ── optional capability ───────────────────────────────────
  /** Runtime preview URL for a live port (§2.1, optional). Absent → capability unsupported. */
  getPreviewUrl?(h: RuntimeHandle, port: number): Promise<string>;
  /** Bulk artifact fetch: gzipped tar of `paths` built inside the runtime,
      downloaded in one transfer. Absent → per-file listFiles + downloadFile. */
  downloadWorkspaceTar?(h: RuntimeHandle, opts: { paths: readonly string[]; excludeDirs?: readonly string[] }): Promise<Buffer>;
}
```

Notes:

- **Workspace contract.** `create` must provision an **empty, run-private workspace directory**, and every `exec`/file operation resolves relative to it. The executor clones the source repo into the workspace root (`git clone <url> .`), which fails on a non-empty directory — a provider whose backend starts in a shared or non-empty location (e.g. a sandbox user's home) must create a dedicated per-run directory itself.
- **Repo checkout & stub injection** are orchestrated by the core executor using `exec` (`git clone`) and `uploadFile` (inject the demo stub agent, `§3.3`), so they are not separate interface methods. Providers with native git may special-case internally, but the interface stays minimal. The stub script bytes are read by `adapters/runtime/stub-agent-source.ts`.
- **File operations are traversal-guarded.** Both implementations resolve paths against the run workspace and refuse any path that escapes it.
- **`listFiles`** walks recursively and returns workspace-relative file paths; a missing directory yields `[]` rather than an error. `excludeDirs` prunes whole subtrees (e.g. `node_modules`) during the walk so huge trees are never enumerated.
- **`exec` streaming** feeds the log pipeline (`§3.5`). The local provider pipes subprocess stdout/stderr; remote providers use their session/exec output API.
- **`downloadWorkspaceTar`** exists because per-file collection is a round-trip per directory plus per file — minutes for a remote provider on a normal repo. The executor prefers it when present and falls back to the walk on any archive failure; extraction happens in the control plane (`core/runs/tar-extract.ts`), which admits regular files only (no symlinks) and enforces the artifact cap during decompression.
- **`signal`** wires cancellation/timeout down to the backend so a long-running agent is actually interrupted, not just abandoned.

### 2.1 `LocalProvider` (mandatory, `§2.2`)

- **Backend:** a subprocess in a per-run temporary workspace directory (`os.tmpdir()/agent-runner/<runId>`), using the host environment minus package-manager-injected `npm_config_*` variables (`§3.3`).
- `create` → mkdir workspace + return handle `{ raw: { workspacePath } }`; the path is derived deterministically from the run id, so the handle round-trips through `runtime_ref_json` and crash-recovery cleanup works after a restart.
- `exec` → `child_process.spawn(command[0], command.slice(1), { cwd, env })`; stream stdout/stderr to `onOutput`; resolve with exit code. `signal` → `child.kill`.
- `uploadFile`/`downloadFile`/`listFiles` → direct `fs` operations under the workspace, traversal-guarded.
- `destroy` → `rm -rf` the workspace (execs own their subprocess, so there is no lingering process to kill). Idempotent.
- No `getPreviewUrl` (capability absent). No `downloadWorkspaceTar` either — local file reads are already single-digit milliseconds, so the bulk path would only add a tar dependency on the host.

Used by the whole test suite and the demo — no credentials (`§8`).

### 2.2 `DaytonaProvider` (real remote, `§2.2`)

Maps near-isomorphically onto the Daytona SDK ([runtime-provider-selection.md](../decisions/runtime-provider-selection.md)):

| Interface method | Daytona SDK |
| :--------------- | :---------- |
| `create`         | `daytona.create({ image: <operator default> })` + `fs.createFolder` (per-run workspace) |
| `exec`           | session API: `executeSessionCommand({ runAsync })` + streamed `getSessionCommandLogs`; abort → `deleteSession`. `buffered` → one-shot `executeCommand` (single round-trip) |
| `uploadFile`     | `sandbox.fs.uploadFile(...)` (native) |
| `downloadFile`   | `sandbox.fs.downloadFile(...)` (native) |
| `downloadWorkspaceTar` | one `tar -czf <workspace>.artifacts.tgz` exec (sibling path, so the archive cannot include itself) + one `fs.downloadFile` |
| `destroy`        | `daytona.delete(sandbox)` |
| `getPreviewUrl`  | `sandbox.getPreviewLink(port)` (returns full `https://` URL) |
| `healthCheck`    | authenticated list call, timed |

A sandbox's default directory is the user's non-empty home, so `create` provisions a dedicated `~/agent-runner/<runId>` workspace (workspace contract above) and stores its path on the handle; all exec/file operations resolve against it. `exec` uses the session API rather than the one-shot `executeCommand` because the latter only returns output on completion — sessions stream logs live and can be deleted to interrupt a cancelled run. The exception is `buffered` execs (short-lived idempotent plumbing like the collection-time git/tar commands): those take the one-shot `executeCommand`, a single toolbox round-trip where the session flow costs five (measured ~2s vs ~5-6s per command). Both forms take a single shell string, so argv/cwd/env are composed into one safely single-quoted command line.

Base image is operator configuration (default Daytona sandbox image ships git/node, `§3.3`). Credentials (`DAYTONA_API_KEY`) come from process env.

Robustness measures (implemented):

- **Transient-network retry.** SDK calls are retried with linear backoff on transient network failures (connection reset, DNS hiccup, …); anything else fails fast. Every retry is logged to the server console (`[daytona] <call> failed (attempt n/3), retrying: <error>`) — a stalled request otherwise eats its whole timeout invisibly.
- **Widened create budget + orphan reclaim.** The SDK waits for a new sandbox to start with a default 60s budget that Daytona intermittently exceeds, so `create` passes a 180s allowance. When create still fails (or a post-create step does), the sandbox may exist with no handle for the executor to destroy — the provider reclaims it by run-id label, best-effort, with auto-stop as the remaining backstop.
- **Tiered slow-call timeout.** Buffered execs and file transfers (upload, download, workspace-archive fetch) are usually seconds but may legitimately run long, so attempt 1 carries the tight request timeout (stall recovery in ~30s — stalled connections were observed eating the full 180s allowance on both an exec and the archive download) and retries carry the slow one; idempotency (the `buffered` contract, and file transfers by nature) makes the kill-and-retry safe.
- **Duplicate-safe command start.** Starting a session command is retried, but a plain retry could run it twice (the request may have reached the sandbox before the connection dropped) — each retry first checks the exec-private session for an already-started command and adopts it.
- **Exit-code poll.** The log stream can close a beat before the exit code is recorded, so the provider polls for the exit code after the stream ends; a transient mid-stream drop degrades to that poll rather than failing the run.
- **Sandbox lifetime & labels.** Sandboxes are created with `autoStopInterval: 0` (the control plane is the lifetime authority) and an `agent-runner/run-id` label for traceability.
- **Idempotent `destroy`.** NotFound from the SDK is tolerated at every step, so cleanup is safe on partially-created or already-deleted sandboxes.
- Same path-traversal guard as the local provider; `listFiles` returns `[]` for a missing directory.

**Sandbox egress is tier-restricted** (discovered in live verification, 2026-07; see [Daytona network limits](https://www.daytona.io/docs/en/network-limits/)). Daytona applies an outbound firewall per billing tier: "essential services" (git hosts, package registries, CDN, platform APIs such as `api.anthropic.com`) are reachable on all tiers, while connections to any other domain are reset during the TLS handshake (SNI-based, surfaces as `ECONNRESET`). On Tier 1/2 this policy **cannot be overridden per sandbox** — passing `networkAllowList` is rejected by the API — which is why `DaytonaProvider` deliberately sets no network parameters. Practical consequence: an agent inside a Daytona sandbox can only call whitelisted endpoints; custom API endpoints (e.g. a non-whitelisted LLM relay) require Tier 3+ (CIDR allowlist, max 5 blocks) or a whitelist request to Daytona support. Symptom to recognise: `git clone`/`npm install` succeed but the agent's API call fails with `ECONNRESET`.

### 2.3 Provider registry

`adapters/runtime/registry.ts` defines a `ProviderRegistry` class (`register` / `get` / `has` / `names`) and `buildProviderRegistry(config)`, which always registers `local` and registers `daytona` only when `DAYTONA_API_KEY` is configured. A run's `provider` field selects the instance. `POST /runs` does not consult the registry — the run is accepted (`202`) and the worker fails it with `PROVIDER_NOT_CONFIGURED` at pickup when the provider is unknown/disabled; at `/providers/test` → `PROVIDER_NOT_CONFIGURED`.

## 3. `DeployAdapter`

Publishes a **local directory of persisted artifacts** to a public URL (`§5`). Deployments read only from persisted artifacts — the runtime is gone by deploy time ([deploy-target-selection.md](../decisions/deploy-target-selection.md)).

```ts
interface DeployInput {
  deploymentId: string;   // the unguessable capability credential (§5)
  runId: string;
  /** Absolute path to the directory to publish (resolved from
   *  data/artifacts/<runId>/<artifactPath>). */
  sourceDir: string;
  /** Called with progress/log lines, appended to the deployment record. */
  onLog?: (line: string) => void;
}

interface DeployResult {
  url: string; // public preview/deploy URL
}

interface DeployAdapter {
  readonly name: string; // "local" | "cloudflare-pages"
  deploy(input: DeployInput): Promise<DeployResult>;
}
```

The interface is deliberately tiny: directory in, URL out (per [deploy-target-selection.md](../decisions/deploy-target-selection.md) "Consequences").

### 3.1 `LocalDeployAdapter` (mandatory, `§5`)

- `deploy` → validate that `sourceDir` exists and is a directory, then return `<base>/preview/<deploymentId>/index.html`. The base URL is the operator's `PUBLIC_BASE_URL` or is derived from the bound host/port, with a `0.0.0.0`/`::` bind rewritten to `localhost` so the link is dereferenceable.
- The `deploymentId → sourceDir` mapping is carried on the `deployments` row (`artifact_path`/`run_id`; no extra table needed), so the adapter holds no state.
- The `GET /preview/:deploymentId/*` route (API layer) resolves the mapping and streams files from the source dir, guarding against path traversal.
- Requires no credentials; reachable only from the host unless tunnelled (documented trade-off).

### 3.2 `CloudflarePagesAdapter` (real cloud, `§5`)

- `deploy` → publish `sourceDir` via the full wrangler-compatible Pages **Direct Upload** flow: fetch a short-lived upload-token JWT for the project, `check-missing` to skip assets the CDN already holds, upload the rest as batched base64 payloads (≤ 40 MiB / ≤ 2000 files per batch), `upsert-hashes` (cache freshness; non-fatal), create the deployment from a file manifest, then poll the deploy stage until it settles; return the provisioned `https://<hash>.<project>.pages.dev` URL.
- File identity is wrangler's content address (`blake3(base64(contents) + extension)`, hex truncated to 32 chars). Assets over 25 MiB are rejected; reserved Pages config files at the root (`_headers`, `_redirects`, `_routes.json`, `_worker.js`) are skipped with a log line.
- Project is lazily created if absent; the name comes from `CF_PAGES_PROJECT` or defaults to `agent-runner-<first 8 chars of the account id>`.
- Credentials: `CF_API_TOKEN`, `CF_ACCOUNT_ID` from process env.
- `onLog` surfaces upload progress into the deployment log.

### 3.3 Deploy registry

`adapters/deploy/registry.ts` defines a `DeployRegistry` class (`register` / `get` / `has` / `names`) and `buildDeployRegistry(config)`, which always registers `local` and registers `cloudflare-pages` only when `CF_API_TOKEN` + `CF_ACCOUNT_ID` are configured. `POST /deployments` selects by `deployTarget`. Unknown/disabled targets and missing cloud creds are the same case — the target simply is not registered — and are rejected synchronously with `400 DEPLOY_NOT_CONFIGURED` before any record is written. (If a target vanishes between create and the async publish, the deploy task fails the record with `DEPLOY_NOT_CONFIGURED` instead of throwing.)

## 4. Adding a new adapter

The extension path required by `§2.2` / `§5`, to be documented in the README:

**New runtime provider** (e.g. Fly.io, worked example in [runtime-provider-selection.md](../decisions/runtime-provider-selection.md)):

1. Add `adapters/runtime/<name>-provider.ts` implementing `RuntimeProvider`.
2. If the backend has no native file API, emulate `uploadFile`/`downloadFile` via `exec` + base64 (documented technique; fragile for binaries).
3. Register it in `buildProviderRegistry` (`registry.ts`), gated on its credentials being present in config (as `daytona` is on `DAYTONA_API_KEY`).
4. No changes to core, API, or schema.

**New deploy target** (e.g. S3/R2, Fly.io):

1. Add `adapters/deploy/<name>-adapter.ts` implementing `DeployAdapter` (directory → URL).
2. Register it in `buildDeployRegistry` (`registry.ts`), gated on its credentials being present in config (as `cloudflare-pages` is on `CF_API_TOKEN` + `CF_ACCOUNT_ID`).
3. No changes to core, API, or schema.

## 5. How this satisfies requirements

- Full interface coverage of `§2.1` (lifecycle, exec, logs via `onOutput`, file up/down, optional preview).
- Local implementations for both interfaces guarantee the credential-free path (`§2.2`, `§5`).
- One real cloud implementation each (Daytona, Cloudflare Pages).
- Adapter-swappability is testable: the suite injects a mock/local provider (`§8`, "the provider adapter can be swapped or mocked").

## 6. Open questions (resolved)

Both questions are resolved in the implementation:

- **`start` semantics:** kept in the interface as a no-op for Local/Daytona (both effectively start on `create`); backends that separate the two (Fly.io) can implement it for real.
- **`downloadFile` for directories:** artifact collection uses `listFiles` + per-file `downloadFile`, with `excludeDirs` pruning during the walk so remote listing stays cheap. The optional bulk `downloadWorkspaceTar` (`§2`) was added later for remote providers, where per-file round-trips are too slow; the walk remains the universal fallback.
