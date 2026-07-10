<h1 align="center">Agent Runner</h1>

<p align="center">
  A control plane that runs agents in remote sandboxes —
  create a run, stream logs, collect artifacts, and deploy the result with one API call.
</p>

<p align="center">
  <img src="docs/assets/console.png" alt="Agent Runner web console: a runs list with running, succeeded, and cancelled claude-code runs on the Daytona provider, and a run detail pane showing streamed logs, the collected diff and artifacts, and one-click deployments to the local and Cloudflare Pages targets" width="900" />
</p>

## Overview

A locally runnable, deployable **remote agent runtime** for Claude Code, Codex, Hermes, and similar CLI agents — with cancellation, timeouts, tenant isolation, secret redaction, and audit logging built in.

Users (or an upstream agent) create a *run* — repo URL + prompt + agent type + provider — over HTTP. The control plane provisions a runtime, clones the repo, executes the agent command, streams redacted logs, collects artifacts, destroys the runtime, and can then publish the artifacts to a preview URL via `POST /deployments`.

- **Runtime providers:** `local` (subprocess, credential-free, always on) and `daytona` (real remote sandbox via the [Daytona](https://www.daytona.io/) SDK, enabled by `DAYTONA_API_KEY`). Pluggable behind a `RuntimeProvider` adapter interface.
- **Deploy targets:** `local` (static preview served by the control plane, always on) and `cloudflare-pages` (Direct Upload API, enabled by `CF_API_TOKEN` + `CF_ACCOUNT_ID`). Pluggable behind a `DeployAdapter` interface.
- **Stack:** TypeScript · Node ≥ 20 · Fastify · Zod · SQLite (Drizzle ORM / better-sqlite3) · Vitest.

Everything works end-to-end with **zero cloud credentials** (local provider + stub agent + local deploy). Cloud paths are opt-in via environment variables.

## Quick start

```bash
pnpm install
pnpm dev          # start the server on http://localhost:3000 (migrations run on boot)
```

Then open **http://localhost:3000/ui** for the web console, or drive the API directly (see below). Docker alternative:

```bash
docker compose up --build    # same server; SQLite + artifacts persist in a named volume
```

### One-command demo

```bash
pnpm demo
```

Boots the full stack in-process (throwaway data dir) and walks the whole flow against the real HTTP API: provider health check → create run (clones `octocat/Hello-World`, runs the stub agent) → idempotency replay → cross-tenant 404 → poll to `succeeded` → logs (with secret-redaction proof) → artifacts → one-click deploy → fetch the preview URL → audit log. Any failed assertion exits non-zero, so it doubles as a smoke test.

Flags: `--base-url <url>` (drive an already-running server), `--repo`, `--ref`, `--provider daytona`, `--deploy cloudflare-pages`, `--agent claude-code`.

### Tests

```bash
pnpm test     # vitest — hermetic, credential-free (in-memory SQLite, mocked cloud SDKs)
pnpm check    # format check + lint + typecheck + tests
```

## Configuration

All configuration is environment variables, validated once at startup (`src/config/env.ts`). **Nothing is required** — with no configuration the server runs with the local provider and local deploy target. Copy `.env.example` to `.env` (git-ignored); `pnpm dev`/`pnpm start`/`pnpm demo` load it automatically.

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | HTTP listen address |
| `NODE_ENV` | `development` | Standard Node environment (`production` in Docker) |
| `PUBLIC_BASE_URL` | derived | Base URL used in local preview links |
| `DATA_DIR` | `./data` | SQLite file + artifact bytes |
| `RUN_TIMEOUT_SECONDS_DEFAULT` | `3600` | Default run timeout (max 86400) |
| `REDACTION_MIN_LENGTH` | `6` | Minimum secret length registered for redaction |
| `AGENT_TEMPLATES_JSON` | — | JSON registry of agent templates merged onto the built-ins (add or replace agent types without touching source) |
| `DAYTONA_API_KEY` | — | **Setting this registers the `daytona` provider** |
| `DAYTONA_IMAGE` | — | Optional Daytona sandbox image |
| `CF_API_TOKEN` + `CF_ACCOUNT_ID` | — | **Both set registers the `cloudflare-pages` deploy target** |
| `CF_PAGES_PROJECT` | auto | Optional Pages project name (lazily created otherwise) |

Any other variable in the control plane's environment (e.g. `ANTHROPIC_AUTH_TOKEN`) can be referenced by a run's `secretRefs` — see [Production requirements](#production-requirements--how-each-is-implemented).

`GET /meta` reports what is actually enabled (`agentTypes`, `providers`, `deployTargets`, default timeout), so clients can discover capabilities instead of guessing.

## Using the API

The API is unauthenticated by design; the caller identifies the tenant with an **`X-Owner-Id` header** (a stand-in for real auth — see [Production requirements](#production-requirements--how-each-is-implemented)). Missing header → `401 MISSING_OWNER_HEADER`.

### Create a run

```bash
curl -s -X POST http://localhost:3000/runs \
  -H 'content-type: application/json' \
  -H 'x-owner-id: alice' \
  -H 'idempotency-key: demo-001' \
  -d '{
    "source": { "repoUrl": "https://github.com/octocat/Hello-World" },
    "agentType": "stub",
    "prompt": "Write a static web page (index.html) that introduces this repository.",
    "provider": "local",
    "secretRefs": [],
    "timeoutSeconds": 600
  }'
```

Returns `202` with the run (`200` + the same run on an idempotent replay). Then poll:

```bash
curl -s -H 'x-owner-id: alice' http://localhost:3000/runs/<runId>
curl -s -H 'x-owner-id: alice' 'http://localhost:3000/runs/<runId>/logs?after=0'
curl -s -H 'x-owner-id: alice' http://localhost:3000/runs/<runId>/artifacts
curl -s -H 'x-owner-id: alice' -X POST http://localhost:3000/runs/<runId>/cancel
```

Run statuses: `queued → provisioning → running → succeeded | failed | cancelled | timed_out`. Logs are cursor-paginated (`?after=<seq>`); artifacts stream from `GET /runs/:id/artifacts/<path>`. Artifacts are collected best-effort *after* the terminal status is set; the run's `artifactsCollectedAt` timestamp marks when the artifact list is final. With the default artifact scope, a `changes.patch` artifact (the agent's diff against the cloned base commit, including untracked files) is always collected alongside the workspace files.

### One-click deploy

After a run succeeds, publish its artifacts with a single API call — no SSH, no manual steps:

```bash
curl -s -X POST http://localhost:3000/deployments \
  -H 'content-type: application/json' \
  -H 'x-owner-id: alice' \
  -d '{ "runId": "<runId>", "deployTarget": "local" }'
```

Returns `201` with a `pending` deployment; poll `GET /deployments/:id` until `succeeded` and open the returned `url` (for `local`, a `/preview/<deploymentId>/…` link served by the control plane; for `cloudflare-pages`, a real `*.pages.dev` URL). The response also carries `logs` — the deploy adapter's progress lines, filled in as the deploy executes. `artifactPath` (alias `workspacePath`) selects a subdirectory of the run's artifacts (relative, no `..` — traversal is rejected with `400 VALIDATION_ERROR`); omitted, the site root is inferred: if every collected artifact shares a single top-level directory (e.g. `output/`), that directory is deployed, otherwise the whole artifact root is. `GET /deployments?runId=<runId>` lists a run's deployments. Deployments read **persisted artifacts only** — the runtime is already destroyed — and are audited twice: `deployment.created` on create, `deployment.finished` (with success/failure outcome) at the terminal state. Failures are structured (`DEPLOY_NOT_CONFIGURED`, `DEPLOY_ERROR`, …).

### Endpoint summary

| Method & path | Purpose |
| :--- | :--- |
| `POST /runs` | Create a run (`Idempotency-Key` supported) |
| `GET /runs` · `GET /runs/:id` | List / fetch runs (owner-scoped) |
| `GET /runs/:id/logs?after=&limit=` | Cursor-paginated logs |
| `POST /runs/:id/cancel` | Cancel a queued/provisioning/running run |
| `GET /runs/:id/artifacts` · `GET /runs/:id/artifacts/*` | List / stream artifacts |
| `POST /deployments` · `GET /deployments?runId=` · `GET /deployments/:id` | One-click deploy + list + status |
| `POST /providers/test` | Provider connectivity check (`{ ok, latencyMs }`) |
| `GET /audit-logs` | Owner's audit trail, newest first |
| `GET /meta` | Enabled agent types / providers / deploy targets |
| `GET /healthz` | Liveness (alias `/health`) |
| `GET /preview/:deploymentId/*` | Public static preview for local deployments |
| `GET /ui` | Web console (single-page, zero build step) |

Every error is a structured envelope — never a bare 500:

```json
{ "error": { "code": "RUN_NOT_FOUND", "message": "…", "details": { } } }
```

Codes include `VALIDATION_ERROR`, `MISSING_OWNER_HEADER`, `RUN_NOT_FOUND`, `DEPLOYMENT_NOT_FOUND`, `INVALID_STATE`, `IDEMPOTENCY_KEY_CONFLICT`, `PROVIDER_NOT_CONFIGURED`, `PROVIDER_ERROR`, `SECRET_NOT_FOUND`, `DEPLOY_NOT_CONFIGURED`, `DEPLOY_ERROR`, `ARTIFACT_NOT_FOUND`.

## Architecture

Four layers; dependencies point downward only (full design in [`docs/design/`](docs/design/README.md), starting with [architecture.md](docs/design/architecture.md)):

```
API (Fastify)          routes · tenancy hook · validation · error envelope
  └─ Core              RunService · Worker · state machine · executor ·
       │               secrets/redaction · artifact collection · audit ·
       │               DeploymentService
       ├─ Adapters     RuntimeProvider (local, daytona)
       │               DeployAdapter  (local, cloudflare-pages)
       └─ Storage      Drizzle/SQLite repositories + filesystem artifact store
```

One Node process hosts both the HTTP API and an in-process worker loop — the database is the queue. Boot order (`src/index.ts`): load config → open DB → apply migrations → crash-recovery sweep → start worker → listen.

### Run lifecycle

The state machine (`src/core/runs/state-machine.ts`) is the sole writer of `runs.status`; every transition is an atomic compare-and-set UPDATE, so cancel vs. timeout vs. natural completion race safely and exactly one terminal state wins.

The worker polls every second (plus an immediate nudge on `POST /runs`), enforces deadlines, and drives each picked-up run through the executor:

```
queued → provisioning   provider.create() · git clone --depth 1 · setup commands
       → running        resolve secrets → exec agent command, stream logs
       → succeeded/failed   by exit code
finally: collect artifacts (best-effort) → provider.destroy()   [audited]
```

### Data model

SQLite (WAL) at `<DATA_DIR>/agent-runner.db`; artifact bytes on the filesystem at `<DATA_DIR>/artifacts/<runId>/` (the DB stores metadata only). Schema in `src/storage/schema.ts`; migrations generated by drizzle-kit into `drizzle/` and applied on boot (or manually via `pnpm db:migrate`).

| Table | Contents |
| :--- | :--- |
| `runs` | owner, source repo/ref, agent type, prompt, provider, env, secret **names**, artifact paths, timeout, status, deadline, runtime handle (JSON), base SHA, error code/message, idempotency payload hash, timestamps (incl. `artifacts_collected_at`); partial unique index on `(owner_id, idempotency_key)` |
| `run_logs` | append-only `(run_id, seq)` log lines with stream (`stdout`/`stderr`/`system`/`agent` — the agent process's stdout, tagged for UI highlighting), pre-redacted |
| `artifacts` | per-run file metadata (path, size, content type); unique `(run_id, path)` |
| `deployments` | run, owner, target, artifact path, `pending/deploying/succeeded/failed`, URL, error, adapter log lines |
| `audit_logs` | owner, actor, action, target, `success/failure` outcome, detail JSON |

### Runtime provider adapters

`RuntimeProvider` (`src/adapters/runtime/provider.ts`) is a pure I/O contract — no state machine, retries, or audit inside adapters:

```
name · healthCheck() · create({runId}) → RuntimeHandle · start · stop ·
destroy (idempotent) · exec(handle, {command: string[], cwd, env, onOutput,
signal}) · uploadFile · downloadFile · listFiles · getPreviewUrl? (optional)
```

`RuntimeHandle` is plain-serializable and persisted on the run, so a restarted control plane can still destroy the runtime of a run it lost.

- **`local`** — subprocess per exec in a per-run temp workspace (`$TMPDIR/agent-runner/<runId>`), path-traversal-guarded. Isolation is workspace-level only (it is the credential-free demo/test path, not a security sandbox).
- **`daytona`** — one Daytona sandbox per run (`autoStopInterval: 0`; the executor owns the lifetime), exec via the session API with streamed logs and exit-code polling, files via the sandbox FS API, preview links via `getPreviewLink`. See [docs/decisions/runtime-provider-selection.md](docs/decisions/runtime-provider-selection.md) for why Daytona was chosen over Cloudflare Sandbox / Fly.io Machines / Modal / E2B.

**Adding a provider** (Fly.io, Modal, Cloudflare Sandbox, …): implement `RuntimeProvider`, add one env-gated `registry.register(...)` line in `buildProviderRegistry` (`src/adapters/runtime/registry.ts`), and runs can select it by name via the `provider` field. Deploy targets follow the same pattern in `src/adapters/deploy/registry.ts`. Tests demonstrate the swap: the whole e2e suite runs against an in-memory `FakeProvider`, and the Daytona adapter is tested against a fully mocked SDK.

### Agent commands

`agentType` maps to a template in `src/config/agent-templates.ts`:

```ts
{ command: string[], setupCommands: string[][], env: Record<string, string> }
```

`{{PROMPT}}` is substituted as a **discrete argv element** (never shell-interpolated; no placeholder → the prompt is appended as the final argument). Built-in types:

- **`claude-code`** — real wiring: setup installs `@anthropic-ai/claude-code` into `.agent-runner/claude-cli/` inside the workspace (confined there so the agent's diff and artifacts stay clean), then runs the installed `claude` binary with `--print --dangerously-skip-permissions "<prompt>"`. Credentials come from the run's `secretRefs` (e.g. `["ANTHROPIC_AUTH_TOKEN"]`), never from the template. `pnpm demo --agent claude-code` exercises it.
- **`stub`** — credential-free demo agent (`src/agent-stub/stub-agent.mjs`, injected into the workspace only for stub runs): streams logs, writes `index.html` + `result.json`, exits 0.

Only agents that run out of the box are built in. Adding `codex`, `hermes`, or any other CLI agent needs no code change — set `AGENT_TEMPLATES_JSON` (validated at startup, merged onto the built-ins; an existing key replaces that built-in):

```bash
AGENT_TEMPLATES_JSON='{"codex":{"command":[".agent-runner/codex-cli/node_modules/.bin/codex","exec","--dangerously-bypass-approvals-and-sandbox","{{PROMPT}}"],"setupCommands":[["npm","install","--prefix",".agent-runner/codex-cli","@openai/codex"]]}}'
```

The same conventions as the built-in `claude-code` template apply: install the CLI under `.agent-runner/` (via `npm --prefix`) so the workspace filter keeps the install out of the agent's diff and artifacts, and invoke the installed binary by path — a bare local `npm install` would leave it off `PATH`. `codex exec` is the CLI's non-interactive mode; `--dangerously-bypass-approvals-and-sandbox` is its analogue of `--dangerously-skip-permissions`, acceptable because the runtime is already a disposable per-run sandbox. Credentials (e.g. `OPENAI_API_KEY`) come from the run's `secretRefs`, never from the template.

…or bake the CLI into a provider image via `DAYTONA_IMAGE` and skip `setupCommands` entirely (e.g. `{"hermes":{"command":["hermes","run","{{PROMPT}}"]}}`).

## Production requirements — how each is implemented

**Tenant isolation.** Every service query filters by the resolved owner; cross-tenant access to a run, its logs, its artifacts, or cancel returns the same `404` as a nonexistent id (existence is not revealed). The `X-Owner-Id` header is an explicit stand-in for real authentication — the isolation logic is real, the identity layer is not (see production gaps below).

**Secrets boundary.** Runs carry secret **names** only (`secretRefs`); values live solely in the control plane's environment and are resolved at execution time, injected into the agent process, and registered with a per-run redactor. Redaction happens by construction: every log line is scanned (literal match, longest-first) and rewritten to `[REDACTED]` **before** persisting, and every collected **text artifact** (anything that decodes as strict UTF-8, including `changes.patch`) goes through the same scan before its bytes are stored. Artifact collection additionally excludes secret-bearing files (`.env*`, `*.pem`, `*.key`, `id_rsa*`, `.npmrc`, `.netrc`, …) and build/VCS directories. API responses never echo secret values; a missing secret fails the run (`SECRET_NOT_FOUND`) before the agent starts. Deployment logs pass through a redactor seeded with the configured provider/deploy credentials, so a deploy CLI echoing its token never lands in the database. Known redaction limits: the scan is literal, so values shorter than `REDACTION_MIN_LENGTH`, a secret split across two log chunks, base64/otherwise-encoded reflections, and secrets embedded in binary artifacts are not caught — the primary defense remains keeping values out of stored paths entirely.

**Timeout.** The control plane is the timeout authority: `deadlineAt` is set when a run leaves the queue, the worker checks deadlines every tick, CASes the run to `timed_out`, and aborts the in-flight exec; artifact collection and runtime destruction still happen.

**Cancellation.** `POST /runs/:id/cancel` CASes the status to `cancelled` (with a `run.cancelled` audit entry in the same transaction), then aborts the executor's `AbortController` — SIGTERM locally, session deletion on Daytona. Cleanup runs through the executor's `finally` as usual.

**Idempotency.** `Idempotency-Key` + a SHA-256 hash of the canonical request payload, enforced by a partial unique index on `(owner_id, idempotency_key)`. Replay with the same payload returns the original run (`200`); the same key with a different payload is a structured `409 IDEMPOTENCY_KEY_CONFLICT`. Insert-first, so concurrent duplicates cannot both win.

**Audit log.** `run.created`, `agent.started`, `run.cancelled`, `deployment.created`, `deployment.finished` (with success/failure outcome), and `runtime.destroyed` (with success/failure outcome) are recorded — synchronously, inside the same transaction as the state change where one exists — and queryable at `GET /audit-logs`.

**Persistence.** Runs, logs, artifact metadata, deployments, and audit logs are in SQLite; artifact bytes on disk. Everything survives restarts (Docker setup mounts `/data` as a volume).

**Cleanup.** Runtime destruction is owned by the run lifecycle: the executor's `finally` destroys the runtime on every terminal path exactly once (audited), and a boot-time crash-recovery sweep settles any run left in-flight by a dead process — `timed_out` when its deadline passed during the downtime, `failed` (`ORCHESTRATOR_RESTARTED`) otherwise — and best-effort-destroys its persisted runtime handle. Cleanup never touches the runtime of a healthy running run — cancel/timeout only win the status CAS and abort the signal.

**Structured errors.** A global error handler maps domain errors to the `{ error: { code, message, details } }` envelope; unexpected exceptions become `INTERNAL_ERROR` with the original logged server-side only.

**Bounded resources.** Per-run log volume is capped at 10 MiB (truncation is announced with a system log line); artifact collection is capped at 100 MiB, enforced before any bytes are persisted.

## What's missing for production

- **Real authentication/authorization.** `X-Owner-Id` is trusted as-is; it needs API keys/OIDC, and `actor` should become a real principal distinct from the tenant.
- **Log/exec transport is polling**, not streaming (no SSE/WebSocket tail).
- **Storage is single-node.** SQLite (single-writer, on local disk) should become a real database server (e.g. PostgreSQL) for concurrent writers, HA, and backups; artifact bytes on the local filesystem should move to object storage (e.g. S3/R2) so the control plane can scale horizontally and artifacts survive the node. The repository/`ArtifactStore` interfaces are already in place, so this is a swap of adapters, not a redesign.
- **No artifact/DB garbage collection or retention policy** (runtimes are cleaned up; stored bytes grow forever).
- **No rate limiting / quotas / per-tenant concurrency caps.**
- **Agent CLI installs run per-run** for the `claude-code` template (an `npm install` during provisioning, confined to `.agent-runner/` and excluded from artifacts/diffs); a baked provider image (`DAYTONA_IMAGE`) would eliminate the per-run install cost.
- **Observability** is limited to audit + logs; no metrics/tracing.
- **No automatic pull request creation.** Run results are exposed as diffs/artifacts only; pushing a branch and opening a PR against the source repo (e.g. via the GitHub API) is left to the caller.

## AI assistance

**I owned the design and review; Claude Code wrote the implementation.**

The architecture and every decision documented in [`docs/`](docs/) — adapter boundaries, provider/deploy-target choices, run-lifecycle semantics — are mine.
Claude Code wrote most of the TypeScript and prose against those designs; I reviewed every change and sent work back when I found problems.
