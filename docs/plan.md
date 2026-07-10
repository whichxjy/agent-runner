# Development Plan

Status: **active** (2026-07)

A phased implementation checklist for Agent Runner, ordered by dependency so each phase leaves something runnable. Derived from [requirements.md](requirements.md) and the [design docs](design/README.md). Section references (`§`) point at `requirements.md` unless noted.

## Resolved design decisions

The open questions across the design docs are locked to their recommended defaults for v1. Revisit any of these only if implementation surfaces a concrete problem.

| Area | Decision |
| :--- | :------- |
| `GET /deployments/:id` (api-design §7) | Include it — needed to observe the async deploy lifecycle. |
| Deploy sync vs. async (api-design §7) | Uniform async: `201 pending` + poll `GET /deployments/:id`; both adapters share one contract. |
| Log timestamp on the wire (api-design §7) | ISO-8601 strings in responses; stored as epoch ms. |
| Local provider log transport (architecture §8) | Line-based framing to keep `seq` stable. |
| Cloudflare Pages project (architecture §8) | Lazy-create with optional `CF_PAGES_PROJECT` override. |
| `start` semantics (adapter §6) | Keep in the interface; no-op for Local/Daytona. |
| Directory download (adapter §6) | `listFiles` + per-file `downloadFile` as the baseline; providers may implement the optional `downloadWorkspaceTar` bulk fast path (Daytona does), with the per-file walk as the fallback. |
| Worker poll interval (run-lifecycle §11) | ~1s poll + in-memory nudge fired after `POST /runs`. |
| Redaction minimum length (security §8) | Register secret values ≥ 6 chars only, to avoid over-redaction. |
| Log byte totals after restart (data-model §8) | Recompute on demand from `run_logs`. |

Provider and deploy-target selection are already fixed by their dedicated docs: **Daytona** ([decisions/runtime-provider-selection.md](decisions/runtime-provider-selection.md)) and **Cloudflare Pages** ([decisions/deploy-target-selection.md](decisions/deploy-target-selection.md)), each alongside the mandatory local adapter.

## Phase 0 — Scaffolding

- [x] pnpm project + TypeScript config + Vitest + Fastify (Drizzle + better-sqlite3 land in Phase 1)
- [x] ESLint (type-aware) + Prettier + `lint`/`format` scripts
- [x] `config/env.ts` (Zod-parsed process env → typed config)
- [x] `config/agent-templates.ts` (agentType → command / setupCommands / env)
- [x] `pnpm dev` (tsx) entrypoint; `docker compose up` with a mounted data volume

## Phase 1 — Storage layer

- [x] add Drizzle ORM + `better-sqlite3` + `drizzle-kit` dependencies
- [x] `storage/schema.ts`: `runs`, `run_logs`, `artifacts`, `deployments`, `audit_logs` (with the partial unique index on `(owner_id, idempotency_key)`)
- [x] `drizzle-kit generate` migrations + `storage/migrate.ts` (apply on startup)
- [x] repositories (one per aggregate) + `artifact-store.ts` (filesystem read/write/stream)
- [x] enable `PRAGMA foreign_keys = ON` + WAL journal mode

## Phase 2 — Core business logic (no HTTP framework dependency)

- [x] `state-machine.ts`: compare-and-set atomic transitions + allowed-transition table
- [x] `errors.ts`: typed `AppError` hierarchy (code + HTTP status + details) for the §5.2 catalogue
- [x] `secrets/resolver.ts` + `secrets/redactor.ts` (sensitive-string registry + scan/replace)
- [x] `log-pipeline.ts` (redact → append + 10 MB cap); `artifact-collector.ts` (100 MB cap enforced before persist)
- [x] `audit-service.ts` (in-transaction with the recorded state change where possible)
- [x] `run-service.ts` (create/list/get/cancel + idempotency), `deployment-service.ts`, `provider-test-service.ts`

## Phase 3 — Adapters

- [x] `RuntimeProvider` interface + `LocalProvider` (subprocess + per-run temp workspace)
- [x] `DeployAdapter` interface + `LocalDeployAdapter` (static preview route)
- [x] `agent-stub/stub-agent.mjs` (demo stub agent, injected at provisioning)
- [x] provider + deploy registries (name → instance, env-gated)

## Phase 4 — Worker / execution pipeline

- [x] `worker.ts`: `queued` pickup + deadline (timeout) poller
- [x] `executor.ts`: provision → setup → running → execute → collect → terminal → cleanup
- [x] timeout (AbortSignal), cancellation, crash-recovery sweep (mark non-terminal `failed`/`timed_out` + destroy on startup)

## Phase 5 — API layer

- [x] `app.ts` + tenancy hook (`X-Owner-Id` → `401 MISSING_OWNER_HEADER`) + global error handler (structured envelope)
- [x] routes: `runs`, `deployments`, `providers`, `audit`, `preview`
- [x] Zod request/response validation bound per route (`fastify-type-provider-zod`)
- [x] async deploy task (`deploy-executor.ts`): CAS `pending → deploying → succeeded/failed` + adapter call, wired via `onDeploymentCreated` (was implied by `POST /deployments` but not yet built)
- [x] pagination `total`: `countRuns`/`countAuditLogs` service + repository helpers

## Phase 6 — Tests (§8 required cases)

Each case is covered at the service level (`test/core/`, `test/storage/`) and, with two exceptions, also over HTTP against the full stack (`test/api/e2e.test.ts`, via a composition-root-equivalent harness in `test/api/harness.ts` running on the in-memory `FakeProvider`). The exceptions: "cleanup does not touch running runs" is service-level only (`test/core/runs/worker.test.ts`), and provider swappability is exercised implicitly by the whole e2e suite running on `FakeProvider` rather than as a dedicated e2e case.

- [x] owner A cannot access owner B's run (cross-tenant → 404)
- [x] a created run can be fetched
- [x] a run progresses `queued` → `provisioning` → `running` → terminal
- [x] logs are queryable
- [x] artifacts are queryable
- [x] cancelling a running run yields `cancelled`
- [x] exceeding the timeout yields `timed_out`
- [x] duplicate idempotency key yields one run
- [x] a deployment writes a deployment record + an audit log entry
- [x] secret values never appear in logs or artifacts (redacted logs; artifact metadata/API responses never hold values, per security §2.2)
- [x] runtime cleanup does not touch runtimes of running runs
- [x] the provider adapter can be swapped or mocked

## Phase 7 — Cloud adapters

The real cloud paths. They need live credentials to verify end-to-end, so they are built after the credential-free core and its §8 tests (Phase 6) are in place, each wired into the existing env-gated registry.

- [x] `DaytonaProvider` (real remote runtime; `DAYTONA_API_KEY`) + register in the provider registry
- [x] `CloudflarePagesAdapter` (Direct Upload; `CF_API_TOKEN`/`CF_ACCOUNT_ID`) + register in the deploy registry

## Resolved notes & known limitations

Items that were once deferred and how they ended up, plus limitations that remain by design.

- **Workspace pollution for real agents** — resolved. The stub is injected only for `agentType=stub`, so a real agent sees the cloned repo exactly as-is. The `claude-code` template installs its CLI under the in-workspace `.agent-runner/` prefix (`AGENT_TOOLING_DIR`), which the workspace filter excludes from artifacts and — via git pathspecs carried by both `git add -N` and `git diff` — from `changes.patch`, so the repo tree stays pristine even without a `.gitignore`. The stub follows the same rule: it is injected as `.agent-runner/stub-agent.mjs`, so it never appears in artifacts or `changes.patch` either.
- **Operator template tooling prefix is unenforced** — known limitation. Operator templates via `AGENT_TEMPLATES_JSON` follow the `.agent-runner/` prefix by convention only; nothing validates it, so a template that installs tooling elsewhere will leak it into artifacts and `changes.patch`.

## Phase 8 — Deliverables

- [x] web console — single-page HTML (zero-dependency, no build step) served at `GET /ui`, driving only the public API; design in [design/ui.md](design/ui.md)
- [x] `scripts/demo.ts` — end-to-end local flow (create run → logs → artifacts → deploy → preview); credential-free by default (in-process boot, LocalProvider + stub + local deploy, real `octocat/Hello-World` clone), with `--base-url` to drive a running server and `--repo/--provider/--deploy/--agent` switches; doubles as a smoke test (idempotency replay, cross-tenant 404, secret redaction in logs and artifacts) — run via `pnpm demo`
- [x] README: setup, testing, provider config, creating a run, one-click deploy, data model, adapter design, agent command substitution, how each §6 production requirement is implemented, and what is still missing for production
- [x] promote the design docs from `draft` to `accepted`; all open-questions sections resolved/closed against the implementation (decisions collected in the "Resolved design decisions" table above)
