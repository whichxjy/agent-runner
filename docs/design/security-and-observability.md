# Security & Observability

Status: **accepted** (2026-07)

The cross-cutting production requirements from `§6`: tenant isolation, the secrets boundary and log redaction, idempotency, the audit log, and the structured error model. These concerns are implemented in the core layer and enforced uniformly across services.

## 1. Tenant isolation (`§6.1`)

- **Assertion:** tenancy is asserted via the `X-Owner-Id` header (a stand-in for real auth, `§9`). The API tenancy hook resolves it once per request; missing → `401 MISSING_OWNER_HEADER`.
- **Public-route exemptions:** a small set of routes is registered outside the tenancy scope and requires no header: `GET /healthz` (+ its `/health` alias), `GET /preview/:deploymentId/*`, and the console at `GET /ui` (with `GET /` redirecting to it). The preview route is a **capability URL** — deliberately unauthenticated, so it is a security-relevant carve-out from tenant isolation: anyone holding a deployment id can view its published site. Everything else, including `GET /meta`, sits behind the tenancy hook and requires the owner header.
- **Enforcement is data-layer, not handler-layer.** `ownerId` is threaded from the hook into every service call and applied as a mandatory predicate in every repository query touching an owned resource (`WHERE owner_id = :ownerId`). There is no code path that reads an owned row without the owner predicate.
- **Non-existence over forbidden:** a run/deployment owned by another tenant returns `404 RUN_NOT_FOUND` (not `403`), so existence is never revealed (`§6.1`). This applies to fetch, list, logs, cancel, artifacts, and deploy.
- **Audit and provider-test:** `GET /audit-logs` is owner-scoped; `POST /providers/test` has no tenant dimension (provider creds are service-level, `§4`) but still requires the header for a consistent actor.

## 2. Secrets boundary & redaction (`§6.2`)

The strongest security invariant: **secret values never persist anywhere** — not in the DB, logs, artifacts metadata, or API responses.

### 2.1 References, not values

- A run stores `secret_refs_json`: an array of **reference names** only (e.g. `["ANTHROPIC_API_KEY"]`).
- Secret *values* live exclusively in the control plane's process environment (operator-configured: `.env` locally; the platform's secret mechanism when deployed, `§6.2`).
- At **injection time** (executor step 4), each referenced name is resolved from `process.env`. A missing reference fails the run with a structured error (`SECRET_NOT_FOUND`) before the agent starts — no silent empty value. An empty-string env value is treated the same as missing: a blank secret is almost certainly a misconfiguration. Because resolution happens inside the async pipeline (after `POST /runs` has already returned `202`), this failure does **not** travel over HTTP: it transitions the run to `failed` with `error_code = SECRET_NOT_FOUND` and is surfaced via `GET /runs/:id` and the run logs, not as a response status. v1 does not pre-validate reference names at create time (the names are opaque until the environment is read at execution); pre-flight validation is a documented future option.

### 2.2 Redaction by construction

- Each resolved secret value is registered in a per-run **sensitive-string registry** (`core/secrets/redactor.ts`) at resolution time.
- The log pipeline (`§3.5`) passes every chunk through the redactor **before** it is written to `run_logs`: each registered value is scan-and-replaced with `[REDACTED]`. Redaction happens on the single write path, so no unredacted chunk is ever persisted — "redaction by construction, not by convention" (`§6.2`).
- Redaction covers both agent stdout/stderr and control-plane `system` events.
- Values are also excluded from artifact metadata and every API response by never being stored in the first place.
- **Deployment logs are redacted too.** The deploy executor passes adapter progress lines through a redactor seeded with the configured provider/deploy credentials (e.g. the Cloudflare token) before persisting them to `deployments.logs_json`, so a deploy CLI/API echoing its own credential never lands in the database.
- **Artifact contents are redacted too (text only).** The artifact collector passes every file that decodes as strict UTF-8 through the same per-run redactor before persisting — classification is by decodability, not extension, so extensionless files and `changes.patch` are covered. Binary files pass through byte-identical (a decode → replace → re-encode round-trip would corrupt them), so a secret embedded inside a binary artifact is not scanned; the workspace filter additionally drops secret-*named* files (`.env`, `*.pem`, `id_rsa`, …) from the default collected set.

### 2.3 Plain env vars are NOT secret

- The `env` field holds plain (non-secret) variables, stored as plaintext and **not** redacted (`§6.2`). The README must state clearly: sensitive values go through `secretRefs`, never `env`. This is a documented contract, not a guardrail we can enforce (we cannot tell a "secret-looking" plain value from a normal one).

### 2.4 Edge cases

- **Short/ambiguous secrets:** a secret value that is a common substring (e.g. `"true"`) would over-redact. Mitigation: only register values at or above a minimum length (default 6, configurable via `REDACTION_MIN_LENGTH`); documented as a known limitation.
- **Encoded secrets:** base64/url-encoded reflections of a secret won't match a literal scan. Out of scope for v1; noted as a limitation (defense is the reference model, which keeps values out of most paths entirely).
- **Chunk-split secrets:** log redaction operates per output chunk, so a secret split across two chunks escapes the literal scan. Known limitation; artifact redaction is not affected (it scans whole files).

## 3. Idempotency (`§6.5`)

- `POST /runs` accepts an optional `Idempotency-Key` header.
- Enforcement is a **partial unique index** on `(owner_id, idempotency_key)` on the `runs` table, not check-then-insert (`§6.5`) — the key and payload hash are carried inline on the run, see [data-model.md](data-model.md) §3.6.
- Flow (single transaction with run creation):
  - Compute `idempotency_payload_hash` over the canonicalised request body.
  - Insert the run (with key + hash) atomically.
  - On unique conflict: load the existing run.
    - hash matches → return the existing run (idempotent replay).
    - hash differs → `409 IDEMPOTENCY_KEY_CONFLICT` (surfaces a caller bug rather than masking it, `§6.5`).
- Race-safe by construction: concurrent duplicates collide on the constraint; exactly one insert wins, the rest read back the winner.

## 4. Audit log (`§6.6`)

- Every auditable action writes one `audit_logs` row (see [data-model.md](data-model.md) §3.5): actor, action, target, timestamp, outcome, optional structured detail.
- Audited actions (`§6.6`): `run.created`, `agent.started`, `run.cancelled`, `deployment.created`, `deployment.finished`, `runtime.destroyed`. This is a closed set — a run *failure* (e.g. `AGENT_FAILED`, `SECRET_NOT_FOUND`) produces no audit row of its own; it is recorded on the run (`error_code`, `error_message`) and in the run logs instead. Entries that can carry `outcome: failure`: `runtime.destroyed` (a best-effort destroy that errored, no detail) and `deployment.finished` (a failed deploy, with `detail_json: { errorCode }`; a succeeded deploy carries `detail_json: { url }`).
- Writes happen inside the same transaction as the state change they record where possible (e.g. `run.created` with the run insert), so the audit trail cannot diverge from reality.
- `GET /audit-logs` returns the caller's own records only, paginated, newest first (`§4`).

## 5. Structured errors (`§6.9`)

### 5.1 Envelope

All failures return a consistent envelope; never a bare 500:

```jsonc
{ "error": { "code": "…", "message": "…", "details": { } } }
```

Domain errors are typed (`core/errors.ts`) and carry an HTTP status + code. The Fastify global error handler maps any thrown `AppError` to the envelope; unknown throws map to `INTERNAL_ERROR` with a generic message (no stack or secret leakage).

### 5.2 Code catalogue

| Code                         | HTTP | Meaning |
| :--------------------------- | :--: | :------ |
| `MISSING_OWNER_HEADER`       | 401  | `X-Owner-Id` absent |
| `VALIDATION_ERROR`           | 400  | body/params/query failed schema; `details` lists fields |
| `RUN_NOT_FOUND`              | 404  | run absent or owned by another tenant |
| `ARTIFACT_NOT_FOUND`         | 404  | artifact path not found for the run |
| `DEPLOYMENT_NOT_FOUND`       | 404  | deployment absent or cross-tenant |
| `INVALID_STATE`              | 409  | operation not allowed from the current state (cancel terminal run, deploy non-succeeded) |
| `IDEMPOTENCY_KEY_CONFLICT`   | 409  | same key, different payload |
| `SECRET_NOT_FOUND`           | —    | referenced secret missing from env; resolved async, so it fails the run (`error_code`) rather than returning over HTTP (§2.1) |
| `PROVIDER_NOT_CONFIGURED`    | 400  | provider unknown/disabled |
| `PROVIDER_ERROR`             | 502  | any provider I/O failure (bad credentials, network, exec) — adapters wrap all failures under this one code |
| `DEPLOY_NOT_CONFIGURED`      | 400  | deploy target unknown/disabled or missing creds |
| `DEPLOY_ERROR`               | —    | deploy adapter failure; deploys run async, so it lands on the deployment record (`error_code`) rather than returning over HTTP |
| `INTERNAL_ERROR`             | 500  | unmapped failure (generic message) |

Provider/deploy failures during an async run don't return over HTTP (the create call already returned `202`); they are recorded on the run/deployment record (`error_code`, `error_message`) and in the run logs, and surfaced via `GET /runs/:id` and `GET /deployments/:id`.

### 5.3 Run-level `error_code` vocabulary

Distinct from the HTTP envelope codes above, a failed/timed-out run carries a run-level `error_code` surfaced via `GET /runs/:id`:

| Code | Set by | Meaning |
| :--- | :----- | :------ |
| `TIMED_OUT` | deadline poller | run exceeded its timeout budget |
| `ORCHESTRATOR_RESTARTED` | crash recovery | run was in flight across a restart |
| `PROVIDER_NOT_CONFIGURED` | worker pickup | queued run references an unregistered provider |
| `CLONE_FAILED` | executor | `git clone` of the source repo failed |
| `SETUP_FAILED` | executor | a setup command exited non-zero |
| `UNKNOWN_AGENT_TYPE` | executor | no command template for the run's agent type |
| `AGENT_FAILED` | executor | agent process exited non-zero |
| `SECRET_NOT_FOUND` | executor | referenced secret missing/empty in env (§2.1) |

An artifact-collection overflow (`ARTIFACT_CAP_EXCEEDED`) does **not** set the run's `error_code`: collection happens after the terminal status is decided (run-lifecycle §3 step 6), so the overflow is reported as a `system` log line only.

## 6. Observability beyond audit

- **Run logs** (`§3.5`) double as the primary operational trace: lifecycle `system` events interleaved with agent output, cursor-pollable live and after completion.
- **Structured process logging** (Fastify/pino) for the control plane itself (request logging, worker activity) is separate from run logs and must also pass through redaction if it could echo secret values. Kept minimal in v1.
- **`GET /healthz`** liveness endpoint (bonus, not required).

## 7. Requirement traceability

| Requirement (`§6`) | Where satisfied |
| :----------------- | :-------------- |
| 1 Tenant isolation | §1 (data-layer predicate, 404-not-403) |
| 2 Secrets boundary | §2 (references + scan/replace redaction) |
| 5 Idempotency      | §3 (DB uniqueness constraint) |
| 6 Audit log        | §4 (row per action, in-transaction) |
| 9 Structured errors| §5 (envelope + catalogue) |

Requirements 3 (timeout), 4 (cancellation), 7 (persistence), 8 (cleanup) are covered in [run-lifecycle.md](run-lifecycle.md) and [data-model.md](data-model.md).

## 8. Open questions (resolved)

- **Minimum secret length for redaction registration** (§2.4) — resolved: values shorter than a minimum length are not registered; the default is 6 and the threshold is operator-configurable via `REDACTION_MIN_LENGTH`.
- **Process-log redaction scope:** resolved — avoid-logging-bodies: Fastify's default request logging records method/URL/status only, never request bodies, so the redactor applies to run logs only (§2.4).
