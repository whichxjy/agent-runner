# Requirements

This document defines the scope and requirements of **Agent Runner**, a remote agent runtime: a control-plane service for running CLI agents (Claude Code, Codex, Hermes, or similar) in remote, isolated execution environments.

## 1. Overview

Developers typically run agents on their own machines. Agent Runner moves that execution to remote sandboxes/VMs/containers: a user — or another agent acting on a user's behalf — creates a *run* through an HTTP API, providing a repository, a task prompt, and environment configuration. The service provisions a remote runtime, executes the agent inside it, streams logs, collects artifacts, and can deploy the results to a publicly reachable URL — all without any manual steps.

The project is a **control plane**, not an agent itself. The value is in the orchestration: runtime lifecycle management, multi-tenant isolation, secrets handling, timeouts, cancellation, cleanup, and auditability.

### Core concepts

- **Run** — a business record of one task execution: owner, prompt, agent type, status, logs, artifacts, timestamps. Runs are persisted indefinitely.
- **Runtime** — an ephemeral compute environment (sandbox, microVM, or container) provisioned from a provider. Each run owns at most one runtime; the runtime's lifecycle is embedded in the run's lifecycle (provision → execute → collect artifacts → destroy). Runtimes are never shared across runs.
- **Provider** — a pluggable adapter that maps runtime operations onto a concrete backend (e.g. Fly.io Machines, Daytona, Cloudflare Sandbox, Modal, or a local process/container).
- **Deployment** — the publication of a run's artifacts to an accessible URL via a pluggable deploy adapter.

## 2. Runtime providers

### 2.1 Provider adapter interface

Providers are integrated behind a single adapter interface. All business logic (state machine, timeout, cancellation, audit) lives in the core layer; adapters perform pure I/O against the backend. The interface must support:

- create runtime
- start runtime
- stop runtime
- destroy runtime
- run a command (exec)
- stream or fetch logs
- upload/write files into the runtime
- download/read files or artifacts from the runtime
- expose a preview/deploy URL, where the backend supports it (optional capability; adapters may omit it)

### 2.2 Required implementations

- **At least one real remote provider** (e.g. Fly.io Machines, Daytona, Cloudflare Sandbox, or Modal Sandboxes) must be integrated end to end.
- **A local provider** (subprocess or local container) must be included so the full flow — including tests and the demo — works with no cloud account or credentials.
- Additional providers do not need to be implemented, but the README must explain how to add one.

## 3. Agent runs

### 3.1 Run model

A run includes at least:

- `ownerId` (tenant)
- source: a public repository URL, with an optional `ref` (branch, tag, or commit; defaults to the repository's default branch). Private repositories and uploaded files are out of scope for v1; see §9.
- `agentType` (e.g. `claude-code`, `codex`, `hermes`)
- prompt / task instruction
- environment variables and secret references (see §6.2)
- runtime provider selection
- `timeoutSeconds` (optional; see §6.3)
- optional `artifactPaths` (verbatim paths; see §3.4)
- status: `queued`, `provisioning`, `running`, `succeeded`, `failed`, `cancelled`, `timed_out`
- logs
- artifacts
- `startedAt` / `finishedAt`

### 3.2 Run lifecycle

```
queued → provisioning → running → succeeded | failed | cancelled | timed_out
```

- All status transitions are written by the control plane. The agent inside the runtime reports nothing; its only signal to the control plane is the process exit code.
- State transitions must be atomic; competing transitions (e.g. cancel vs. timeout) must never produce two terminal states.
- **Scheduling:** run creation persists the run as `queued` and returns; an in-process worker picks it up immediately and drives it forward. There is no global or per-tenant concurrency cap in v1 (see §9), so `queued` is typically brief.
- **Crash recovery:** on startup, the service marks every non-terminal run as `timed_out` (when its deadline had already passed) or `failed` (with an "orchestrator restarted" reason) and makes a best effort to destroy any runtime recorded for it. Resuming in-flight runs across restarts is out of scope (§9).
- **Success criterion:** a run is `succeeded` when the agent command exits with code 0, and `failed` otherwise (including provider errors during provisioning). Richer signals (e.g. agent-runtime hooks reporting task outcome) are a documented future extension.
- Artifacts must be copied out of the runtime and persisted by the control plane **before** the runtime is destroyed.

### 3.3 Configurable agent command and runtime environment

The agent command is configuration, not code: each agent type maps to an operator-configured template with three parts:

- `command` — the agent invocation as an argv array (e.g. `["claude", "-p", "{{prompt}}"]`); the prompt is always a discrete element (see below).
- `setupCommands` (optional) — commands run during `provisioning` to prepare the runtime (e.g. `npm i -g @anthropic-ai/claude-code`). Setup output is written to the run logs; a setup failure fails the run.
- `env` (optional) — extra environment variables for the agent process.

The runtime **base image is provider-level operator configuration**, not part of the agent template and not tenant-selectable: one generic image per provider (Daytona uses its default sandbox image, which ships git/node; the local provider uses the host environment). v1 deliberately uses a single generic image plus per-run `setupCommands` rather than per-agent prebaked images; the latter is a performance optimization deferred to §9.

Real agent binaries are not required for development or evaluation; a stub agent script must be provided for the demo path. The stub is **not** baked into any image: the control plane injects it into the workspace during `provisioning` via the provider adapter's file-upload capability. Because stub injection and real-agent installation share the same template mechanism, substituting real Claude Code / Codex / Hermes binaries is a configuration change (swap `setupCommands` and `command`), which the README must document.

Agent command templates are **operator configuration** (service-side), not tenant-supplied — tenants choosing arbitrary commands would amount to arbitrary command execution as a feature and is out of scope.

The prompt is tenant-supplied input: it must be passed to the agent process as a discrete argv element (or via stdin/file), never interpolated into a shell command string. Template substitution that builds a shell string from the prompt would be command injection.

### 3.4 Artifacts

Artifacts are collected and persisted by the control plane when the run reaches a terminal state, before the runtime is destroyed. By default the **entire workspace** is the artifact set — an agent's output is the modified repository tree — filtered to exclude VCS and dependency directories (`.git`, `node_modules`, …) and secret-bearing files (`.env`, `.env.*`, …). A synthetic `changes.patch` artifact (the agent's diff against the cloned base commit, including untracked files) is collected alongside the workspace files. A run may optionally narrow the set with explicit `artifactPaths` (verbatim file or directory paths, e.g. `dist`; globs are not supported). Collection is attempted on **every** terminal state — including `failed`, `cancelled`, and `timed_out` — on a best-effort basis (partial output is valuable for debugging); a collection failure never changes the run's terminal status.

- Persisted artifacts live on the control plane's local filesystem under a data directory (e.g. `data/artifacts/<runId>/...`, alongside the SQLite file); the database stores artifact *metadata* only (run, relative path, size, timestamps), never file contents. Files on disk can be streamed directly by `GET /runs/:id/artifacts` and served by the local deploy adapter. When the control plane itself is deployed, the data directory maps to the platform's persistent disk (Docker volume, Fly Volume, …); object storage is a future extension (§9).
- Total artifact size is capped (default 100 MB). Exceeding the cap aborts collection: no artifacts are persisted (no silent truncation), the failure is recorded as a run log event, and the run's terminal status is unaffected — the run may be `succeeded` with zero artifacts and a recorded collection error.
- Deployments read exclusively from persisted artifacts (see §5); the live workspace is never a deploy source, because the runtime is destroyed at terminal state.

### 3.5 Logs

Run logs consist of the agent process's stdout/stderr plus control-plane lifecycle events ("provisioning runtime", "agent started", …). The pipeline is provider-agnostic:

1. The provider adapter fetches/streams output chunks from the runtime (local: pipe from the subprocess; remote: the provider's exec/session output API).
2. The core layer redacts secret values (see §6.2) before persistence.
3. Chunks are appended to a `run_logs` table (`runId, seq, timestamp, stream, content`) — persistence in the database satisfies restart survival with a single write path.

Logs are read via cursor polling (`GET /runs/:id/logs?after=<seq>`), with identical semantics while running and after completion. Per-run log volume is capped (default 10 MB); overflow is dropped and recorded as a "logs truncated" event. SSE streaming is an optional bonus, not required.

## 4. HTTP API

Exact shapes may vary, but the API must support at least:

- `POST /runs` — create a run (async; returns immediately with `queued`)
- `GET /runs` — list the caller's runs (paginated: `limit`/`offset`, newest first)
- `GET /runs/:id` — fetch one run
- `GET /runs/:id/logs` — fetch run logs (cursor polling; see §3.5)
- `POST /runs/:id/cancel` — cancel a run (allowed from `queued`, `provisioning`, and `running`)
- `GET /runs/:id/artifacts` — list persisted artifact metadata (`path`, `size`, `contentType`)
- `GET /runs/:id/artifacts/*path` — stream one persisted artifact file
- `POST /providers/test` — validate provider connectivity/credentials before creating runs (e.g. `{ "provider": "daytona" }` performs a lightweight authenticated call and returns ok/latency or a structured error such as `PROVIDER_ERROR`). Provider credentials are service-level operator configuration shared by all tenants, so this endpoint has no tenant dimension.
- `POST /deployments` — deploy a run's artifacts (see §5)
- `GET /deployments?runId=…` — list a run's deployments, newest first
- `GET /deployments/:id` — poll one deployment's status (deploys are async; see §5)
- `GET /audit-logs` — list audit records scoped to the caller's own resources (paginated, newest first)
- `GET /meta` — report enabled capabilities (agent types, providers, deploy targets, default timeout) so clients can discover instead of guess
- `GET /healthz` — liveness check (`GET /health` is kept as an alias)
- `GET /ui` — minimal web console (`GET /` redirects to it)

All endpoints are tenant-scoped (see §6.1), except the public health, UI, and preview routes. Tenancy is asserted via the `X-Owner-Id` request header (a stand-in for real auth; see §9); a missing header returns `401` with a structured `MISSING_OWNER_HEADER` error. Failures return structured errors (see §6.9).

## 5. Agent-facing one-click deploy

After a run completes, the caller — a human or an upstream agent — must be able to publish the run's workspace or artifacts through a single API call, with no manual steps (no SSH, no console clicks).

- `POST /deployments`
  - input: `runId`, `deployTarget`, and an optional `artifactPath` (a path *within the run's persisted artifacts*; defaults to the artifact root). `workspacePath` is accepted as an alias of `artifactPath`: because the whole workspace is persisted as artifacts by default (§3.4), a workspace-relative path is just an artifact subpath. Deployments read only from persisted artifacts — the runtime and its workspace are already destroyed by the time a deployment can happen (§3.4).
  - output: deployment status, logs, and a preview URL or deployment URL
- Only `succeeded` runs can be deployed; deploying a run in any other state returns a structured `INVALID_STATE` error. (Artifacts of failed runs remain downloadable for debugging via `GET /runs/:id/artifacts/...`, they just cannot be published.)
- Deployments have their own lifecycle: `pending → deploying → succeeded | failed`.
- A run may be deployed multiple times; each `POST /deployments` creates a new deployment record and earlier deployments remain valid.
- Every deployment writes an audit log entry.
- Deployment failures return structured errors and are recorded.
- Deployment URLs are public, with the unguessable random `deploymentId` acting as the credential ("URL as capability"). The run/deployment API itself remains tenant-scoped; only the published artifact is link-shareable. This trade-off must be documented in the README.
- Credentials for real deploy targets are service-level operator configuration (environment variables), like provider credentials. The mandatory local deploy adapter requires none.

Deploy targets are pluggable adapters. Two are in scope for v1 (selection rationale in [decisions/deploy-target-selection.md](decisions/deploy-target-selection.md)):

- A **local deploy adapter** (mandatory): publishes artifacts through the service's own static file route (e.g. `/preview/:deploymentId/`), guaranteeing the full flow works without any external deployment account.
- A **Cloudflare Pages adapter** (the real cloud target): uploads the artifact directory via the Pages Direct Upload API and returns the public `*.pages.dev` URL. Requires an operator-configured API token; the Pages project is either created lazily by the adapter or named in operator configuration (documented in the README).

Further targets (Fly.io, Modal, S3/R2 static hosting) may be added behind the same interface.

Note the two distinct "preview" notions:

- **Runtime preview** (§2.1, optional): a URL exposing a port of a live runtime while the run is in progress; gone once the runtime is destroyed.
- **Deployment URL** (this section, required): a URL serving persisted artifacts after the run finishes; independent of any runtime.

## 6. Production requirements

1. **Tenant isolation** — an owner cannot read, list, cancel, or deploy another owner's runs. Cross-tenant access returns "not found" rather than revealing existence.
2. **Secrets boundary** — the database stores secret *references*, never values. Secret values live in the control plane's process environment (operator-configured; `.env` locally, the platform's secret mechanism — `docker run -e`, `fly secrets`, etc. — when the control plane itself is deployed). A run references secrets by name; values are resolved from the environment at injection time. Each resolved value is registered as a sensitive string for its run and **scanned-and-replaced** with `[REDACTED]` in every log chunk before persistence — redaction by construction, not by convention. Secrets are likewise excluded from artifacts metadata and API responses. Plain (non-secret) environment variables are stored as plaintext in the database and are **not** redacted — the README must state that sensitive values go through secret references, never plain env vars. A tenant-scoped secrets store is out of scope (§9).
3. **Timeout** — a run exceeding its time budget transitions to `timed_out` and its runtime is stopped. Runs may set `timeoutSeconds`; the default is 1 hour and the hard cap is 24 hours. The clock starts when the run enters `provisioning` (queue time does not consume the budget). The control plane is the sole authority: it enforces the deadline by polling run deadlines, never by trusting anything inside the runtime (an in-runtime `timeout` wrapper may be added as defense in depth, but is not the source of truth). Poll-based enforcement also means timeouts survive service restarts.
4. **Cancellation** — a run in `queued`, `provisioning`, or `running` can be cancelled; it transitions to `cancelled` and the service makes a best effort to stop and destroy any underlying runtime (including one mid- provisioning).
5. **Idempotency** — `POST /runs` accepts an idempotency key; repeated requests with the same key, owner, and payload return the existing run rather than creating a duplicate. The same key with a **different** payload returns `409 Conflict` (surfacing a caller bug instead of masking it). Enforcement must be race-safe (database constraint, not check-then-insert).
6. **Audit log** — run creation, agent start, cancellation, deployment, and runtime destruction each write an audit record (actor, action, target, timestamp, outcome).
7. **Persistence** — runs, logs, artifacts, deployments, and audit logs survive service restarts.
8. **Cleanup** — runtimes are destroyed when their run reaches a terminal state or times out. Cleanup must never destroy the runtime of a run that is still running.
9. **Structured errors** — failures return a consistent error envelope with a machine-readable code (e.g. `RUN_NOT_FOUND`, `INVALID_STATE_TRANSITION`, `PROVIDER_ERROR`), a message, and optional details — never a bare 500.

## 7. Technical requirements

- TypeScript service; SQLite or PostgreSQL for persistence.
- Single-command local startup (e.g. `pnpm dev` or `docker compose up`).
- A documented schema initialization step.
- A README covering setup, testing, API usage, data model, provider and deploy adapter design, agent command substitution, and how each production requirement (§6) is implemented.
- A demo script exercising the full flow end to end on the local path.
- No UI is required; a minimal CLI or UI is a bonus.

## 8. Test requirements

The test suite must cover at least:

- owner A cannot access owner B's run
- a created run can be fetched
- a run progresses through `queued` / `provisioning` / `running` / a terminal status
- logs are queryable
- artifacts are queryable
- cancelling a running run yields `cancelled`
- exceeding the timeout yields `timed_out`
- duplicate creation with the same idempotency key yields one run
- a deployment writes a deployment record and an audit log entry
- secret values never appear in logs or artifacts
- runtime cleanup does not touch runtimes of running runs
- the provider adapter can be swapped or mocked

Tests run against the local/mock provider so they are fast, deterministic, and require no cloud credentials.

## 9. Out of scope (for now)

Deferred to future work, and documented as such:

- Warm runtime pools / runtime reuse across runs, including keeping a runtime alive after the run ends (e.g. for deploy-from-live-workspace or interactive debugging). Kept strictly 1 run : 1 runtime, destroyed at terminal state, for isolation, cost, and cleanup simplicity; deployments read from persisted artifacts instead.
- Private repository sources (extension path: a git token supplied via the secret-reference mechanism, injected at clone time) and uploaded-files sources; public repos with an optional `ref` are in scope (§3.1)
- A tenant-scoped secrets store (`POST /secrets`, encrypted at rest); secret values are service-level environment configuration in v1
- Per-tenant provider/deploy-target credentials (service-level in v1)
- Real authentication/authorization (tenancy is asserted via a caller header; production would use real auth)
- Horizontal scaling of the scheduler (single-process worker loop)
- Concurrency limits, global or per-tenant, and any run queueing policy (runs execute as soon as they are created)
- Resuming in-flight runs across service restarts (marked `failed`/`timed_out` on startup; see §3.2)
- Retention policies for logs and artifacts (persisted indefinitely in v1)
- Object storage (S3/R2) for artifacts, making the control plane stateless (local filesystem data directory in v1)
- Tenant-defined agent command templates (operator configuration only, to avoid arbitrary-command-execution-as-a-feature)
- Per-agent-type prebaked runtime images/snapshots (agent binaries baked in, skipping `setupCommands` for faster starts); v1 uses one generic image per provider (§3.3)
- SSE/streaming log delivery (cursor polling in v1)
- Exposing the optional runtime preview URL (§2.1) through the run API
- Retry policies for failed runs
- Richer run outcome signals via agent-runtime hooks (exit code only in v1)
- Quotas, billing, and rate limiting
