# Data Model

Status: **accepted** (2026-07)

Storage design for Agent Runner: the relational schema (SQLite via Drizzle ORM), the artifact file store, migrations, and how the schema satisfies the persistence and isolation requirements. See [architecture.md](architecture.md) §3.4 for where this layer sits.

## 1. Storage split

Two stores, by nature of the data:

1. **Relational (SQLite)** — all business records and metadata: runs, logs, artifact *metadata*, deployments, audit logs (idempotency is carried on `runs`, §3.6). Single file under the data directory (`data/agent-runner.db`).
2. **Artifact file store (filesystem)** — artifact *bytes* under `data/artifacts/<runId>/...`. The database never stores file contents (`§3.4`). Files are streamed directly by the artifacts route and read by the local deploy adapter.

Rationale: keeping bytes out of the DB keeps the DB small and lets the HTTP layer stream files with `sendFile`/ranged reads. When the control plane is deployed, the data directory maps onto a persistent disk (`§3.4`).

## 2. Conventions

- **IDs** — random unguessable strings (e.g. `nanoid`, 21 chars). `run_...`, `dep_...`, `art_...` prefixes for legibility. Deployment IDs double as the "URL as capability" credential (`§5`), so they must be cryptographically unguessable.
- **Timestamps** — stored as integer epoch milliseconds (SQLite has no native datetime); Drizzle `integer(..., { mode: 'timestamp_ms' })`.
- **Enums** — stored as `text` with a Drizzle/Zod-enforced union; SQLite has no enum type.
- **Tenancy** — every tenant-owned table carries `owner_id` and is always queried with an `owner_id` predicate (`§6.1`); see [security-and-observability.md](security-and-observability.md).
- **JSON columns** — structured config (env, artifactPaths, command) stored as JSON text via Drizzle's `{ mode: 'json' }`; validated by Zod on the way in.

## 3. Tables

### 3.1 `runs`

The central business record (`§3.1`).

| Column             | Type            | Notes |
| :----------------- | :-------------- | :---- |
| `id`               | text PK         | `run_<nanoid>` |
| `owner_id`         | text, indexed   | tenant (`§6.1`) |
| `status`           | text            | `queued`\|`provisioning`\|`running`\|`succeeded`\|`failed`\|`cancelled`\|`timed_out` |
| `source_repo_url`  | text            | public repo URL (`§3.1`) |
| `source_ref`       | text nullable   | branch or tag (`git clone --branch`; commit SHAs are not supported); null → default branch |
| `agent_type`       | text            | key into the agent-template registry |
| `prompt`           | text            | tenant input; passed as discrete argv (never shell-interpolated) |
| `provider`         | text            | runtime provider name (`local`\|`daytona`) |
| `env_json`         | json            | plain (non-secret) env vars — stored plaintext (`§6.2`) |
| `secret_refs_json` | json            | array of secret *reference names* — never values (`§6.2`) |
| `timeout_seconds`  | integer         | default 3600, hard cap 86400 (`§6.3`) |
| `artifact_paths_json` | json nullable | explicit collection paths; null → whole workspace (`§3.4`) |
| `idempotency_key`  | text nullable   | caller-supplied key; see §3.6 |
| `idempotency_payload_hash` | text nullable | hash of the canonicalised create body; conflict detection (§3.6) |
| `deadline_at`      | integer nullable| set when entering `provisioning`; timeout authority (`§6.3`) |
| `runtime_ref_json` | json nullable   | provider-specific handle (sandbox id, pid, workspace path) for cleanup |
| `base_sha`         | text nullable   | source HEAD captured after clone; diff base for `changes.patch` (`§3.4`) |
| `error_code`       | text nullable   | terminal failure reason |
| `error_message`    | text nullable   | |
| `created_at`       | integer         | |
| `started_at`       | integer nullable| set at `provisioning` (`§3.1`) |
| `finished_at`      | integer nullable| set at terminal state |
| `artifacts_collected_at` | integer nullable | set when best-effort artifact collection settles; signals clients the artifact list is final (`§3.4`) |

Indexes: `(owner_id, created_at)` for listing (newest-first ordering is applied at query time); `(status)` for the worker to find `queued` runs and non-terminal runs with deadlines. **Partial unique index** on `(owner_id, idempotency_key) WHERE idempotency_key IS NOT NULL` — the race-safe idempotency constraint (§3.6). Partial so the many runs created without a key are exempt (SQLite excludes `NULL`s from a partial index).

Note: `secret_refs_json` holds only names; resolved values live in process env and are never persisted (`§6.2`).

### 3.2 `run_logs`

Append-only log chunks (`§3.5`).

| Column       | Type          | Notes |
| :----------- | :------------ | :---- |
| `run_id`     | text          | FK → runs.id; leading column of the composite PK, so no standalone index |
| `seq`        | integer       | monotonic per run; cursor for `?after=` polling |
| `timestamp`  | integer       | epoch ms |
| `stream`     | text          | `stdout`\|`stderr`\|`system` (lifecycle events)\|`agent` (the agent process's stdout, tagged by the executor so the UI can highlight the answer) |
| `content`    | text          | already redacted before insert (`§6.2`) |

Primary key: `(run_id, seq)`. This composite PK makes cursor polling a range scan and guarantees ordering. `seq` is allocated per-run by the log pipeline.

Volume cap: per-run log bytes capped (default 10 MB); on overflow a single `system` "logs truncated" event is written and further chunks dropped (`§3.5`). The running total is tracked in memory per active run and can be recomputed from the table on restart.

### 3.3 `artifacts`

Metadata only; bytes on disk (`§3.4`).

| Column         | Type          | Notes |
| :------------- | :------------ | :---- |
| `id`           | text PK       | `art_<nanoid>` |
| `run_id`       | text, indexed | FK → runs.id |
| `path`         | text          | relative path within `data/artifacts/<runId>/` |
| `size`         | integer       | bytes |
| `content_type` | text          | inferred from extension |
| `created_at`   | integer       | |

Unique: `(run_id, path)`. Listing (`GET /runs/:id/artifacts`) reads this table; streaming (`GET /runs/:id/artifacts/*path`) resolves `path` against the file store. The 100 MB total cap (`§3.4`) is enforced during collection *before* any metadata row is written — on overflow, nothing is persisted and a collection error is written as a `system` log line (no audit entry — there is no matching audit action).

### 3.4 `deployments`

Deployment records and their own lifecycle (`§5`).

| Column          | Type          | Notes |
| :-------------- | :------------ | :---- |
| `id`            | text PK       | `dep_<nanoid>` — the unguessable capability credential (`§5`) |
| `run_id`        | text, indexed | FK → runs.id |
| `owner_id`      | text, indexed | tenant (deploy is tenant-scoped; the URL is not) |
| `deploy_target` | text          | `local`\|`cloudflare-pages` |
| `artifact_path` | text nullable | subpath within persisted artifacts; null → root (`§5`) |
| `status`        | text          | `pending`\|`deploying`\|`succeeded`\|`failed` |
| `url`           | text nullable | preview/deploy URL on success |
| `error_code`    | text nullable | |
| `error_message` | text nullable | |
| `logs_json`     | text (JSON) nullable | adapter progress lines, updated while the deploy executes (line-capped) |
| `created_at`    | integer       | |
| `finished_at`   | integer nullable | |

A run may have many deployments; earlier ones remain valid (`§5`).

### 3.5 `audit_logs`

One row per auditable action (`§6.6`).

| Column        | Type          | Notes |
| :------------ | :------------ | :---- |
| `id`          | text PK       | `aud_<nanoid>` |
| `owner_id`    | text, indexed | scopes `GET /audit-logs` to the caller (`§4`) |
| `actor`       | text          | the owner id in v1 (worker-driven events also record the run's owner; a real principal awaits real auth) |
| `action`      | text          | `run.created`\|`agent.started`\|`run.cancelled`\|`deployment.created`\|`deployment.finished`\|`runtime.destroyed`\|… |
| `target_type` | text          | `run`\|`deployment` (`runtime.destroyed` targets its `run`) |
| `target_id`   | text          | |
| `outcome`     | text          | `success`\|`failure` |
| `detail_json` | json nullable | structured extras (error code, provider, url) |
| `created_at`  | integer       | |

Index: `(owner_id, created_at)` for paginated listing (newest-first ordering is applied at query time).

### 3.6 Idempotency (on `runs`)

Race-safe idempotency for `POST /runs` (`§6.5`) is carried by the `runs` table itself — the `idempotency_key` and `idempotency_payload_hash` columns (§3.1) plus the **partial unique index** on `(owner_id, idempotency_key) WHERE idempotency_key IS NOT NULL`. For v1 an idempotency key maps one-to-one onto a single run, so a dedicated table would add a join and a second write without buying anything; keeping the mapping on the run is the simpler choice.

The constraint is a **database uniqueness guarantee**, not check-then-insert (`§6.5`). Flow:

- Insert the run with its `idempotency_key` + `idempotency_payload_hash` in one transaction.
- On unique-index conflict: load the existing run. If its `idempotency_payload_hash` matches → return that run. If it differs → `409 Conflict` (`IDEMPOTENCY_KEY_CONFLICT`).

This makes concurrent duplicate creates converge on one run without a read-modify-write window. (A dedicated `idempotency_keys` table, decoupling the key's lifecycle/TTL from the run and generalising to other endpoints, is a documented future option if idempotency expands beyond run creation — §9.)

## 4. Relationships

```
owners (implicit, via owner_id — no auth table in v1, §9)
  └─< runs                     (idempotency key/hash carried inline, §3.6)
        ├─< run_logs        (by run_id, seq)
        ├─< artifacts        (metadata; bytes at data/artifacts/<runId>/)
        └─< deployments
  └─< audit_logs             (owner-scoped)
```

There is no `owners` table in v1: tenancy is asserted via header (`§9`), so `owner_id` is an opaque string, not a foreign key. Because v1 has no authentication, there is no owner entity (credentials, profile) to persist — `owner_id` only needs to exist as an isolation predicate on each owned table.

**Future extension:** when real auth enters scope (`§9`), an `owners` table (id, credentials/identity, created_at) becomes the natural home for account data, and `owner_id` on the owned tables becomes a foreign key into it. This is additive — the existing `owner_id` columns keep their meaning — so it does not require reshaping the current schema.

## 5. Migrations & schema initialization

- Schema is defined as code in `storage/schema.ts` (Drizzle). Migrations are **generated** via `drizzle-kit generate` into `drizzle/` (SQL files checked in) and **applied** on startup by `storage/migrate.ts` before the server listens (`§7` documented schema-init step).
- `pnpm db:generate` regenerates migrations after a schema change; `pnpm db:migrate` applies them manually. Startup runs the same apply step so a fresh checkout is ready after `pnpm dev`.
- Foreign keys are enabled (`PRAGMA foreign_keys = ON`); `WAL` journal mode for concurrent read while the worker writes.

## 6. Concurrency & transactions

- Single-process, single writer (the worker) plus API request handlers. With `better-sqlite3` (synchronous) and WAL, writes are serialized by SQLite; reads don't block.
- **Atomic transitions** (`§3.2`): status changes are `UPDATE ... WHERE id = ? AND status = ?` (compare-and-set). A transition that affects zero rows means someone else already moved the run (e.g. cancel raced timeout) and is handled as a no-op — guaranteeing a single terminal state. Detailed in [run-lifecycle.md](run-lifecycle.md).
- Run creation (including its idempotency key/hash) + audit write happen in one transaction.

## 7. How this satisfies requirements

- **Persistence across restarts (`§6.7`)** — every record is in SQLite; log chunks land in `run_logs` on a single write path so in-flight logs survive restart.
- **Secrets boundary (`§6.2`)** — only `secret_refs_json` (names) is stored; values never touch the DB; log `content` is redacted before insert.
- **Tenant isolation (`§6.1`)** — `owner_id` on every owned table, always in the query predicate; cross-tenant reads return "not found".
- **Metadata-only artifacts (`§3.4`)** — `artifacts` holds path/size/type; bytes on disk.
- **Idempotency (`§6.5`)** — partial unique index on `(owner_id, idempotency_key)` on the `runs` table.

## 8. Open questions (resolved)

- **Log volume tracking after restart:** resolved — recompute on demand: the `LogPipeline` seeds `seq` and the running byte total from `run_logs` on construction, so no counter is persisted on `runs`.
- **Postgres parity:** closed as deferred — `timestamp_ms` integers and JSON-as-text port cleanly; revisit if/when Postgres is enabled (`§7`).
