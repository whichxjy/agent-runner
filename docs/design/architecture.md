# Architecture

Status: **accepted** (2026-07)

This document describes the technical architecture of **Agent Runner**: the layering, module structure, technology choices, and how a run flows through the system. It is the entry point for the design docs; see the [design README](README.md) for the full map.

## 1. Goals and constraints

Derived from [requirements.md](../requirements.md):

- **Local-first.** The full flow — create run, execute agent, collect artifacts, deploy — must run on one machine with a single command and no cloud credentials (`§7`). Cloud paths (Daytona, Cloudflare Pages) are opt-in via environment configuration.
- **Control plane, not agent.** All value is in orchestration: lifecycle, isolation, secrets, timeouts, cancellation, cleanup, audit (`§1`).
- **Single process.** One Node process hosts the HTTP API and the in-process worker loop. No external queue, no separate worker service (`§3.2`, `§9`). Horizontal scaling is out of scope.
- **Pluggable I/O boundaries.** Runtime execution and artifact publication sit behind adapter interfaces so backends can be swapped without touching core logic (`§2.1`, `§5`).
- **Persistence survives restarts.** Runs, logs, artifacts metadata, deployments, and audit logs live in SQLite; artifact bytes live on the local filesystem (`§6.7`).

## 2. Technology stack

| Concern            | Choice                     | Rationale |
| :----------------- | :------------------------- | :-------- |
| Language / runtime | TypeScript on Node.js      | Matches the provider/deploy SDK ecosystems (`§7`). |
| HTTP framework     | **Fastify**                | Built-in schema validation (reused for request validation and typed responses), first-class TypeScript, low overhead, clean plugin/hook model for tenancy and error handling. |
| Persistence        | **SQLite** via **Drizzle ORM** | TypeScript-first schema-as-code, generated SQL migrations, no heavy runtime; single-file DB fits single-command startup. Driver: `better-sqlite3` (synchronous, fast, simplest for a single-process worker). |
| Validation         | **Zod**                    | Runtime validation of request bodies and agent-template config; shared types between validation and TS. Wired into Fastify via a type-provider. |
| Testing            | **Vitest**                 | Fast, TS out of the box, good watch/CI ergonomics; tests run against the local provider (`§8`). |
| Remote runtime     | **Daytona** SDK            | Selected provider ([runtime-provider-selection.md](../decisions/runtime-provider-selection.md)). |
| Cloud deploy       | **Cloudflare Pages** API   | Selected deploy target ([deploy-target-selection.md](../decisions/deploy-target-selection.md)). |

The DB layer is thin enough that a Postgres swap (`§7` allows either) is a Drizzle dialect change plus connection wiring, not a rewrite.

## 3. Layering

The system is organised into four layers. Dependencies point **downward only**: the API layer depends on core, core depends on adapters and storage, adapters depend on nothing internal. This keeps all business logic in the core layer and makes adapters pure I/O.

```
┌─────────────────────────────────────────────────────────────┐
│  API layer (Fastify)                                          │
│  routes · tenancy hook · request validation · error envelope  │
└───────────────────────────────┬───────────────────────────────┘
                                 │ calls services
┌───────────────────────────────▼───────────────────────────────┐
│  Core layer (business logic — no I/O framework knowledge)      │
│  RunService · DeploymentService · ProviderTestService          │
│  Worker loop · run state machine · timeout & cancel · redaction│
│  secret resolution · artifact collection · audit               │
└──────────┬───────────────────────────────────┬────────────────┘
           │ uses                               │ uses
┌──────────▼─────────────┐          ┌───────────▼────────────────┐
│  Adapters (pure I/O)   │          │  Storage layer              │
│  RuntimeProvider:      │          │  Drizzle repositories       │
│   - LocalProvider      │          │  (runs, logs, artifacts,    │
│   - DaytonaProvider    │          │   deployments, audit)       │
│  DeployAdapter:        │          │  + artifact file store      │
│   - LocalDeployAdapter │          │  (data/artifacts/<runId>/)  │
│   - CloudflarePages    │          │                             │
└────────────────────────┘          └─────────────────────────────┘
```

### 3.1 API layer

Fastify app. Responsibilities:

- Route definitions (`§4` of requirements) with Zod schemas for request/response validation.
- A **tenancy pre-handler hook** that extracts `X-Owner-Id`; missing header → `401 MISSING_OWNER_HEADER`. The resolved `ownerId` is attached to the request and passed explicitly into every service call.
- A **global error handler** that maps thrown domain errors to the structured error envelope (`§6.9`); never leaks a bare 500.
- A static route for the local deploy adapter (`GET /preview/:deploymentId/*`).

The API layer contains **no business logic** — handlers validate, call a service method, and shape the response.

### 3.2 Core layer

Framework-agnostic. Would run identically under a CLI or a different HTTP framework. Key modules (see §4 for file layout):

- **Services** — `RunService`, `DeploymentService`, `ProviderTestService`, `AuditService`. Transaction-bounded operations that orchestrate storage + adapters. (Artifacts have no service of their own: collection lives in `core/runs/artifact-collector.ts`, bytes in `storage/artifact-store.ts`, metadata in the artifact repository.)
- **Worker loop** — polls for `queued` runs and drives them through the lifecycle; also polls for deadline/timeout enforcement. See [run-lifecycle.md](run-lifecycle.md).
- **Run state machine** — the single authority for status transitions; transitions are atomic conditional DB updates. See [run-lifecycle.md](run-lifecycle.md).
- **Secret resolution & redaction** — resolves secret references from the process environment and registers resolved values as sensitive strings for scan-and-replace redaction. See [security-and-observability.md](security-and-observability.md).
- **Agent template registry** — maps `agentType` → `{ command, setupCommands, env }` from operator configuration; substitutes the prompt as a discrete argv element (never a shell string). See §5.

### 3.3 Adapters

Two interfaces, each with a local and a cloud implementation. Adapters are selected per-request/per-run by name and constructed from operator configuration. Full contracts in [adapter-interfaces.md](adapter-interfaces.md).

### 3.4 Storage layer

- **Relational** — Drizzle repositories over SQLite. One module per aggregate; the schema and migration story is in [data-model.md](data-model.md).
- **Artifact file store** — a filesystem abstraction over `data/artifacts/<runId>/`. The DB stores metadata only; bytes stay on disk and are streamed directly by the artifacts route and read by the local deploy adapter (`§3.4`).

## 4. Module structure

Modules are split by responsibility (per the repo guide), not line count. Source layout:

```
src/
  index.ts                     # composition root: build config, DB, adapters, app, worker; start
  config/
    env.ts                     # parse & validate process env (Zod); typed config object
    agent-templates.ts         # operator-configured agentType → command/setup/env
  api/
    app.ts                     # Fastify instance assembly (plugins, hooks, error handler)
    tenancy.ts                 # X-Owner-Id extraction hook → 401 on miss
    context.ts                 # ApiDeps: shared dependencies handed to routes
    errors.ts                  # API-edge errors (MISSING_OWNER_HEADER, VALIDATION_ERROR)
    error-handler.ts           # global handler: AppError → HTTP envelope mapping
    serializers.ts             # domain rows → wire shapes
    schemas/                   # Zod request/response schemas
      common.ts  runs.ts  deployments.ts  providers.ts  audit.ts  meta.ts
    routes/
      runs.ts                  # POST/GET /runs, GET /runs/:id, logs, cancel, artifacts
      deployments.ts           # POST /deployments, GET /deployments/:id
      providers.ts             # POST /providers/test
      audit.ts                 # GET /audit-logs
      preview.ts               # GET /preview/:deploymentId/* (local deploy adapter)
      health.ts                # GET /healthz (+ /health alias)
      meta.ts                  # GET /meta: agent types, enabled providers/targets, defaults
      ui.ts                    # serves the web console (api/ui/index.html)
    ui/
      index.html               # single-page web console
  core/
    runs/
      run-service.ts           # create/list/get/cancel; idempotency via unique index
      state-machine.ts         # atomic status transitions
      worker.ts                # queued-run pickup + deadline poller + crash recovery
      executor.ts              # provision → setup → execute → collect → destroy
      artifact-collector.ts    # copy out + persist + size cap
      workspace-filter.ts      # VCS/dependency/secret-file exclusions for collection
      log-pipeline.ts          # chunk ingest → redact → append + volume cap
    deployments/
      deployment-service.ts    # create pending deployment + audit
      deploy-executor.ts       # async publish task: pending → deploying → terminal
    providers/
      provider-test-service.ts
    secrets/
      resolver.ts              # env reference resolution
      redactor.ts              # sensitive-string registry + scan/replace
    audit/
      audit-service.ts
    errors.ts                  # domain error types (RUN_NOT_FOUND, INVALID_STATE, …)
  adapters/
    runtime/
      provider.ts              # RuntimeProvider interface
      local-provider.ts        # subprocess + temp workspace
      daytona-provider.ts      # Daytona SDK
      stub-agent-source.ts     # reads the demo stub agent script for injection
      registry.ts              # ProviderRegistry + buildProviderRegistry
    deploy/
      adapter.ts               # DeployAdapter interface
      local-deploy-adapter.ts  # preview-route publication
      cloudflare-pages-adapter.ts  # Pages Direct Upload API
      registry.ts              # DeployRegistry + buildDeployRegistry
  storage/
    db.ts                      # Drizzle + better-sqlite3 connection
    schema.ts                  # table definitions
    ids.ts                     # id generation
    migrate.ts                 # apply migrations on startup
    repositories/
      run-repository.ts  run-log-repository.ts  artifact-repository.ts
      deployment-repository.ts  audit-repository.ts
    artifact-store.ts          # filesystem read/write/stream under data/artifacts
  agent-stub/
    stub-agent.mjs             # demo agent script injected under .agent-runner/ at provisioning
scripts/
  demo.ts                      # end-to-end local demo (§7)
test/
  ...                          # Vitest suites (§8)
```

(Idempotency needs no repository of its own: it is a unique index on the `runs` table, resolved inside `run-service.ts` / `run-repository.ts`.)

Files are candidates for further splitting only when they accumulate unrelated concerns; e.g. `schema.ts` may split per aggregate if it grows.

## 5. Request/run flow (happy path, local provider)

```
POST /runs
  → tenancy hook resolves ownerId
  → RunService.create: validate, resolve idempotency key,
    persist run as `queued`, write audit(run.created),
    return 202 + run (200 on idempotent replay)
  ─ (async) ─────────────────────────────────────────────────────────────
  Worker loop picks up the `queued` run:
    → state-machine: queued → provisioning   (deadline clock starts)
    → executor: provider.create() + upload repo/stub, run setupCommands
    → state-machine: provisioning → running   (audit: agent.started)
    → executor: provider.exec(agent command with prompt as argv element)
        · log-pipeline streams stdout/stderr → redact → run_logs
    → agent exits:
        · state-machine: running → succeeded|failed (by exit code)
        · artifact-collector (best-effort, after the terminal transition —
          run-lifecycle §3): provider.downloadWorkspaceTar when available,
          else listFiles + per-file downloadFile, over the whole workspace
          by default (artifactPaths default ["."]), filtered by
          workspace-filter (VCS/dependency/secret-file exclusions), plus a
          generated changes.patch from the agent's git diff
          → data/artifacts/<runId>
    → executor: provider.destroy()  (audit: runtime.destroyed)
```

Deployment is a separate, later call, and is uniformly async:

```
POST /deployments (runId, deployTarget, artifactPath?)
  → reject unregistered target (400 DEPLOY_NOT_CONFIGURED)
  → DeploymentService: assert run is `succeeded` and owned by caller
  → persist deployment `pending`; audit(deployment.created); return 201
  ─ (async) ─────────────────────────────────────────────────────────────
  deploy-executor task (kicked off out-of-band by the composition root):
    → CAS pending → deploying
    → deploy adapter reads data/artifacts/<runId>/<artifactPath>
      (progress lines persisted onto the record as they arrive)
    → CAS deploying → succeeded|failed; store preview/deploy URL
      (audit: deployment.finished, same transaction)
  Clients poll GET /deployments/:id for the terminal state.
```

## 6. Configuration & startup

- All operator configuration comes from the process environment, parsed and validated once at startup (`config/env.ts`). Missing required config for an *enabled* cloud path fails fast; the local paths need no config. Agent templates can be added or replaced without touching source via `AGENT_TEMPLATES_JSON` (a JSON registry merged onto the built-ins; see §6.1).
- Startup sequence (`index.ts`): load config → open DB → run migrations (`§7` schema init step) → build adapter registries → build the artifact store and agent templates → **crash recovery** (mark non-terminal runs `failed` — or `timed_out` when their deadline passed during the downtime — and best-effort destroy their runtimes; see [run-lifecycle.md](run-lifecycle.md)) → start worker loop → build Fastify app → listen.
- Single command: `pnpm dev` (tsx).

### 6.1 Adding an agent type via `AGENT_TEMPLATES_JSON`

`AGENT_TEMPLATES_JSON` is a JSON registry of agent templates validated at startup and merged onto the built-ins; an existing key replaces that built-in. Adding `codex` needs no code change:

```bash
AGENT_TEMPLATES_JSON='{"codex":{"command":[".agent-runner/codex-cli/node_modules/.bin/codex","exec","--dangerously-bypass-approvals-and-sandbox","{{PROMPT}}"],"setupCommands":[["npm","install","--prefix",".agent-runner/codex-cli","@openai/codex"]]}}'
```

The same conventions as the built-in `claude-code` template apply: install the CLI under `.agent-runner/` (via `npm --prefix`) so the workspace filter keeps the install out of the agent's diff and artifacts, and invoke the installed binary by path — a bare local `npm install` would leave it off `PATH`. `codex exec` is the CLI's non-interactive mode; `--dangerously-bypass-approvals-and-sandbox` is its analogue of `--dangerously-skip-permissions`, acceptable because the runtime is already a disposable per-run sandbox. Credentials (e.g. `OPENAI_API_KEY`) come from the run's `secretRefs`, never from the template.

…or bake the CLI into a provider image via `DAYTONA_IMAGE` and skip `setupCommands` entirely (e.g. `{"hermes":{"command":["hermes","run","{{PROMPT}}"]}}`).

## 7. Cross-cutting concerns

Each is detailed in its own doc:

- Tenancy, secrets & redaction, idempotency, audit, structured errors → [security-and-observability.md](security-and-observability.md).
- State machine, scheduling, timeout, cancellation, cleanup, crash recovery → [run-lifecycle.md](run-lifecycle.md).
- Adapter contracts → [adapter-interfaces.md](adapter-interfaces.md).
- Tables and migrations → [data-model.md](data-model.md).
- Endpoints and payloads → [api-design.md](api-design.md).

## 8. Open questions (resolved)

Both questions are resolved in the implementation:

- **Log transport for the local provider under high volume:** implemented as the `LogPipeline` (`core/runs/log-pipeline.ts`): each chunk is redacted then appended with a monotonically assigned `seq`, seeded from the DB on restart so `seq` stays stable across processes.
- **Cloudflare Pages project provisioning:** lazy-create, with the optional `CF_PAGES_PROJECT` operator override (default name derived from the account id).
