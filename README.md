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

Then open **http://localhost:3000/ui** for the web console, or drive the API directly (see below).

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
| `NODE_ENV` | `development` | Standard Node environment |
| `PUBLIC_BASE_URL` | derived | Base URL used in local preview links |
| `DATA_DIR` | `./data` | SQLite file + artifact bytes |
| `RUN_TIMEOUT_SECONDS_DEFAULT` | `3600` | Default run timeout (max 86400) |
| `REDACTION_MIN_LENGTH` | `6` | Minimum secret length registered for redaction |
| `AGENT_TEMPLATES_JSON` | — | JSON registry of agent templates merged onto the built-ins (add or replace agent types without touching source) |
| `DAYTONA_API_KEY` | — | **Setting this registers the `daytona` provider** |
| `DAYTONA_IMAGE` | — | Optional Daytona sandbox image |
| `CF_API_TOKEN` + `CF_ACCOUNT_ID` | — | **Both set registers the `cloudflare-pages` deploy target** |
| `CF_PAGES_PROJECT` | auto | Optional Pages project name (lazily created otherwise) |

Any other variable in the control plane's environment (e.g. `ANTHROPIC_AUTH_TOKEN`) can be referenced by a run's `secretRefs`. `GET /meta` reports what is actually enabled (`agentTypes`, `providers`, `deployTargets`, default timeout), so clients can discover capabilities instead of guessing.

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

Run statuses: `queued → provisioning → running → succeeded | failed | cancelled | timed_out`. Logs are cursor-paginated (`?after=<seq>`); artifacts stream from `GET /runs/:id/artifacts/<path>`. Artifacts are collected best-effort *after* the terminal status is set (`artifactsCollectedAt` marks when the list is final), and always include a `changes.patch` — the agent's diff against the cloned base commit.

### One-click deploy

After a run succeeds, publish its artifacts with a single API call — no SSH, no manual steps:

```bash
curl -s -X POST http://localhost:3000/deployments \
  -H 'content-type: application/json' \
  -H 'x-owner-id: alice' \
  -d '{ "runId": "<runId>", "deployTarget": "local" }'
```

Returns `201` with a `pending` deployment; poll `GET /deployments/:id` until `succeeded` and open the returned `url` (for `local`, a `/preview/<deploymentId>/…` link served by the control plane; for `cloudflare-pages`, a real `*.pages.dev` URL). `artifactPath` selects a subdirectory of the run's artifacts (traversal is rejected); omitted, the site root is inferred. Deployments read **persisted artifacts only** — the runtime is already destroyed.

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

Every error is a structured envelope — never a bare 500 (full code list in [api-design.md](docs/design/api-design.md)):

```json
{ "error": { "code": "RUN_NOT_FOUND", "message": "…", "details": { } } }
```

## Architecture

Four layers; dependencies point downward only (full design in [`docs/design/`](docs/design/README.md), starting with [architecture.md](docs/design/architecture.md); tables and migrations in [data-model.md](docs/design/data-model.md)):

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

The state machine (`src/core/runs/state-machine.ts`) is the sole writer of `runs.status`; every transition is an atomic compare-and-set UPDATE, so cancel vs. timeout vs. natural completion race safely and exactly one terminal state wins. The worker polls every second (plus an immediate nudge on `POST /runs`), enforces deadlines, and drives each picked-up run through the executor:

```
queued → provisioning   provider.create() · git clone --depth 1 · setup commands
       → running        resolve secrets → exec agent command, stream logs
       → succeeded/failed   by exit code
finally: collect artifacts (best-effort) → provider.destroy()   [audited]
```

Details: [run-lifecycle.md](docs/design/run-lifecycle.md).

### Runtime provider adapters

`RuntimeProvider` (`src/adapters/runtime/provider.ts`) is a pure I/O contract — create/start/stop/destroy/exec/upload/download/listFiles, no state machine or audit inside adapters. The `RuntimeHandle` is plain-serializable and persisted on the run, so a restarted control plane can still destroy the runtime of a run it lost.

- **`local`** — subprocess per exec in a per-run temp workspace, path-traversal-guarded. Isolation is workspace-level only (the credential-free demo/test path, not a security sandbox).
- **`daytona`** — one Daytona sandbox per run, exec via the session API with streamed logs and exit-code polling, preview links via `getPreviewLink`. Why Daytona: [docs/decisions/runtime-provider-selection.md](docs/decisions/runtime-provider-selection.md).

**Adding a provider** (Fly.io, Modal, …): implement `RuntimeProvider`, add one env-gated `registry.register(...)` line, and runs can select it by name. Deploy targets follow the same pattern. Details: [adapter-interfaces.md](docs/design/adapter-interfaces.md).

### Agent commands

`agentType` maps to a template `{ command, setupCommands, env }` in `src/config/agent-templates.ts`; `{{PROMPT}}` is substituted as a **discrete argv element**, never shell-interpolated. Built-in types:

- **`claude-code`** — setup installs `@anthropic-ai/claude-code` into `.agent-runner/` inside the workspace (kept out of the agent's diff and artifacts), then runs it with `--print --dangerously-skip-permissions`. Credentials come from the run's `secretRefs`, never from the template.
- **`stub`** — credential-free demo agent: streams logs, writes `index.html` + `result.json`, exits 0.

Adding `codex`, `hermes`, or any other CLI agent needs no code change — set `AGENT_TEMPLATES_JSON` (merged onto the built-ins; an existing key replaces that built-in), following the same `.agent-runner/` install convention, or bake the CLI into a provider image via `DAYTONA_IMAGE` and skip `setupCommands` entirely.

## Production requirements — how each is implemented

Full treatment in [security-and-observability.md](docs/design/security-and-observability.md) and [run-lifecycle.md](docs/design/run-lifecycle.md).

- **Tenant isolation.** Every query filters by the resolved owner; cross-tenant access returns the same `404` as a nonexistent id. The `X-Owner-Id` header is a stand-in for real auth — the isolation logic is real, the identity layer is not.
- **Secrets boundary.** Runs carry secret **names** only; values live in the control plane's environment and are resolved at execution time. Every log line and text artifact is scanned and rewritten to `[REDACTED]` **before** persisting; secret-bearing files (`.env*`, `*.pem`, …) are excluded from artifact collection; deployment logs pass through a redactor seeded with the provider/deploy credentials.
- **Timeout.** The control plane is the timeout authority: `deadlineAt` is set when a run leaves the queue, the worker CASes expired runs to `timed_out` and aborts the in-flight exec.
- **Cancellation.** `POST /runs/:id/cancel` CASes to `cancelled` (audited in the same transaction) and aborts the executor — SIGTERM locally, session deletion on Daytona.
- **Idempotency.** `Idempotency-Key` + a SHA-256 hash of the canonical payload, enforced by a partial unique index. Same payload → the original run (`200`); different payload → `409 IDEMPOTENCY_KEY_CONFLICT`.
- **Audit log.** `run.created`, `agent.started`, `run.cancelled`, `deployment.created/finished`, `runtime.destroyed` — recorded synchronously with the state change, queryable at `GET /audit-logs`.
- **Persistence.** Runs, logs, artifacts, deployments, and audit logs survive restarts (SQLite + filesystem); point `DATA_DIR` at a persistent disk when deployed.
- **Cleanup.** The executor's `finally` destroys the runtime on every terminal path exactly once (audited); a boot-time crash-recovery sweep settles runs left in-flight by a dead process.
- **Structured errors.** A global error handler maps domain errors to the `{ error: { code, message, details } }` envelope; unexpected exceptions become `INTERNAL_ERROR`, logged server-side only.
- **Bounded resources.** Per-run logs capped at 10 MiB; artifact collection capped at 100 MiB, enforced before any bytes are persisted.

## What's missing for production

- **Real authentication/authorization.** `X-Owner-Id` is trusted as-is; it needs API keys/OIDC, and `actor` should become a real principal distinct from the tenant.
- **Log/exec transport is polling**, not streaming (no SSE/WebSocket tail).
- **Storage is single-node.** SQLite (single-writer, on local disk) should become a real database server (e.g. PostgreSQL) for concurrent writers, HA, and backups; artifact bytes on the local filesystem should move to object storage (e.g. S3/R2) so the control plane can scale horizontally and artifacts survive the node. The repository/`ArtifactStore` interfaces are already in place, so this is a swap of adapters, not a redesign.
- **No artifact/DB garbage collection or retention policy** (runtimes are cleaned up; stored bytes grow forever).
- **No rate limiting / quotas / per-tenant concurrency caps.**
- **Agent CLI installs run per-run** for the `claude-code` template (an `npm install` during provisioning, confined to `.agent-runner/` and excluded from artifacts/diffs); a baked provider image (`DAYTONA_IMAGE`) would eliminate the per-run install cost.
- **Observability** is limited to audit + logs; no metrics/tracing.
- **No automatic pull request creation.** Run results are exposed as diffs/artifacts only; pushing a branch and opening a PR against the source repo (e.g. via the GitHub API) is left to the caller.
