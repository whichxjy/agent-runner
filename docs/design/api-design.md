# API Design

Status: **accepted** (2026-07)

The HTTP contract for Agent Runner. Covers every endpoint from requirements `§4`–`§5`, request/response shapes, the tenancy header, the structured error envelope, and pagination conventions. Framework: Fastify with Zod schema validation (see [architecture.md](architecture.md) §3.1).

## 1. Conventions

### 1.1 Tenancy header

Every endpoint except the public preview route is tenant-scoped. Tenancy is asserted via the `X-Owner-Id` request header (a stand-in for real auth, `§9`).

- Missing header → `401` with `MISSING_OWNER_HEADER`.
- The header value becomes `ownerId` and is applied as a query predicate on every owned resource. Cross-tenant access returns `404` (not `403`), so existence is not revealed (`§6.1`).

### 1.2 Content type & validation

- JSON in, JSON out (except artifact streaming and preview serving).
- Request bodies, params, and query strings are validated by Zod schemas bound to each route. A validation failure → `400 VALIDATION_ERROR` with the offending fields in `details.issues`.

### 1.3 Pagination

List endpoints take `limit` (default 20, max 100) and `offset` (default 0), newest first. Responses include `{ items, limit, offset, total }`.

### 1.4 Error envelope (`§6.9`)

Every failure — including validation and 404 — returns:

```jsonc
{
  "error": {
    "code": "RUN_NOT_FOUND",          // machine-readable, stable
    "message": "Run not found.",       // human-readable
    "details": { }                      // optional, structured
  }
}
```

For `VALIDATION_ERROR`, `details` is `{ "issues": [ { "path", "message" } ] }` — field paths and messages only, never the submitted values.

Never a bare 500. Unhandled exceptions map to `INTERNAL_ERROR` with a generic message (no stack/secret leakage). The one exception to the envelope is the public preview route's 404 (§3.4). See [security-and-observability.md](security-and-observability.md) §5 for the code catalogue.

## 2. Runs

### 2.1 `POST /runs` — create a run (async)

Creates a run, persists it as `queued`, and returns immediately (`§4`). The worker drives it forward.

Headers: `X-Owner-Id` (required), `Idempotency-Key` (optional, `§6.5`).

Request body:

```jsonc
{
  "source": {
    "repoUrl": "https://github.com/acme/site",  // required, public repo
    "ref": "main"                                 // optional; default branch if omitted
  },
  "agentType": "claude-code",                     // agent-template key, e.g. "stub" | "claude-code"
  "prompt": "Build a landing page into output/",  // tenant input; passed as argv element
  "provider": "local",                            // runtime provider name, e.g. "local" | "daytona"
  "env": { "NODE_ENV": "production" },            // optional plain env (plaintext, NOT redacted)
  "secretRefs": ["ANTHROPIC_API_KEY"],            // optional; names resolved from process env
  "timeoutSeconds": 3600,                          // optional; default 3600, cap 86400
  "artifactPaths": ["output"]                      // optional dirs/files (verbatim paths, no globs); default is the whole workspace (".")
}
```

Response `202 Accepted` — the full run record (same shape as `GET /runs/:id`):

```jsonc
{
  "id": "run_V1StGXR8Z5jdHi6BmyT",
  "ownerId": "acme",
  "status": "queued",
  "source": { "repoUrl": "https://github.com/acme/site", "ref": "main" },
  "agentType": "claude-code",
  "prompt": "Build a landing page into output/",
  "provider": "local",
  "env": { "NODE_ENV": "production" },
  "secretRefs": ["ANTHROPIC_API_KEY"],  // names only; secret values never appear
  "timeoutSeconds": 3600,
  "artifactPaths": ["output"],
  "errorCode": null,
  "errorMessage": null,
  "createdAt": "2026-07-08T10:00:00.000Z",
  "startedAt": null,
  "finishedAt": null,
  // Non-null once post-terminal artifact collection has settled — the
  // artifact list is final; poll GET /runs/:id/artifacts until then
  // (run-lifecycle §3.4).
  "artifactsCollectedAt": null
}
```

Idempotency (`§6.5`):
- Same `Idempotency-Key` + same owner + same payload → returns the existing run (`200`), no duplicate created.
- Same key + **different** payload → `409 IDEMPOTENCY_KEY_CONFLICT`.

Validation notes:
- `prompt` is never interpolated into a shell string (`§3.3`); it is stored and later passed as a discrete argv element.
- `provider` and `agentType` are validated only as non-empty strings — they are **not** checked against the registries at create time, so an unknown value is still accepted with `202`. An unknown `provider` is failed asynchronously by the worker (`errorCode: PROVIDER_NOT_CONFIGURED`); an unknown `agentType` fails during execution (`errorCode: UNKNOWN_AGENT_TYPE`). Both surface as a terminal `failed` run, not as a `400`.
- `timeoutSeconds` clamped/validated to `(0, 86400]`.

### 2.2 `GET /runs` — list the caller's runs

Query: `limit`, `offset`. Newest first, owner-scoped.

```jsonc
{
  "items": [ { "id": "run_…", "status": "succeeded", "agentType": "claude-code",
               "provider": "local", "createdAt": "…", "finishedAt": "…" } ],
  "limit": 20, "offset": 0, "total": 3
}
```

### 2.3 `GET /runs/:id` — fetch one run

Owner-scoped. Full run record (status, source, timings, error fields when terminal, `secretRefs` as names only). Not found or cross-tenant → `404 RUN_NOT_FOUND`.

### 2.4 `GET /runs/:id/logs` — cursor polling (`§3.5`)

Query: `after` (last seen `seq`, default 0), `limit` (default 500, max 1000).

```jsonc
{
  "runId": "run_…",
  "entries": [
    { "seq": 1, "timestamp": "…", "stream": "system", "content": "provisioning runtime" },
    { "seq": 2, "timestamp": "…", "stream": "stdout", "content": "…" }
  ],
  "nextAfter": 2,          // pass back as ?after= to continue
  "runStatus": "running"    // lets the client stop polling at a terminal state
}
```

Identical semantics while running and after completion. Secret values are already redacted at persistence (`§6.2`). SSE is a documented bonus, not part of the required contract (`§9`).

### 2.5 `POST /runs/:id/cancel` — cancel (`§6.4`)

Allowed from `queued`, `provisioning`, `running`. Transitions to `cancelled` and best-effort stops/destroys the runtime.

```jsonc
{ "id": "run_…", "status": "cancelled" }
```

- Already terminal → `409 INVALID_STATE` (with current status in `details`).
- Cancel racing timeout resolves to exactly one terminal state (atomic transition; see [run-lifecycle.md](run-lifecycle.md)).

### 2.6 `GET /runs/:id/artifacts` — list artifact metadata (`§4`)

```jsonc
{
  "runId": "run_…",
  "items": [ { "path": "index.html", "size": 1024, "contentType": "text/html" } ]
}
```

Available for any run that has collected artifacts, including `failed` / `timed_out` (partial output is downloadable for debugging, `§3.4`). Collection trails the terminal transition, so an empty list on a just-finished run may mean "not collected yet": the list is final only once the run's `artifactsCollectedAt` is non-null.

### 2.7 `GET /runs/:id/artifacts/*path` — stream one artifact (`§4`)

Streams the file bytes from `data/artifacts/<runId>/<path>` with the stored `Content-Type`. Path is resolved safely (no traversal outside the run's artifact dir). Missing file → `404 ARTIFACT_NOT_FOUND`.

## 3. Deployments (`§5`)

### 3.1 `POST /deployments` — publish artifacts

Headers: `X-Owner-Id` (required).

Request:

```jsonc
{
  "runId": "run_…",
  "deployTarget": "local",           // registered deploy target, e.g. "local" | "cloudflare-pages"
  "artifactPath": "."                 // optional; subpath within persisted artifacts, default root
  // "workspacePath" is accepted as an alias for artifactPath — the whole
  // workspace is persisted under the artifact root, so a workspace-relative
  // path is just an artifact subpath. If both are provided they must match
  // (400 VALIDATION_ERROR otherwise).
}
```

Response `201 Created` (deployment starts async in `pending`):

```jsonc
{
  "id": "dep_9mK2p…",
  "runId": "run_…",
  "deployTarget": "local",
  "artifactPath": null,
  "status": "pending",
  "url": null,
  "errorCode": null,
  "errorMessage": null,
  "logs": [],
  "createdAt": "…",
  "finishedAt": null
}
```

Rules:
- `deployTarget` is an open string checked against the deploy-target registry: unknown/disabled targets are rejected synchronously with `400 DEPLOY_NOT_CONFIGURED` before any record is written.
- `artifactPath`/`workspacePath` must be a relative path with no `..` segments (`400 VALIDATION_ERROR` otherwise) — a traversal could otherwise point the deploy at another run's (another tenant's) artifact directory. The deploy executor re-checks the resolved path as defence in depth.
- Run must be owned by the caller (`404 RUN_NOT_FOUND` otherwise) and `succeeded` — any other state → `409 INVALID_STATE` (`§5`).
- Each call creates a new deployment; earlier deployments stay valid (`§5`).
- Writes audit entries: `deployment.created` on create, `deployment.finished` (outcome success/failure) when the async task reaches a terminal state (`§6.6`).

### 3.2 `GET /deployments?runId=…` — list a run's deployments

Owner-scoped. Returns `{ "deployments": [ … ] }`, newest first, each item shaped as in §3.3. An absent or cross-tenant `runId` → `404 RUN_NOT_FOUND`, so a caller can tell "no deployments yet" apart from "no such run".

### 3.3 `GET /deployments/:id` — deployment status

Owner-scoped. Returns status, `url` when `succeeded`, structured error when `failed`, and the adapter's progress log lines (filled in as the deploy executes, so a polling client sees diagnostics mid-flight).

```jsonc
{
  "id": "dep_…", "runId": "run_…", "deployTarget": "local",
  "artifactPath": null,
  "status": "succeeded",
  "url": "http://localhost:3000/preview/dep_9mK2p…/index.html",
  "errorCode": null, "errorMessage": null,
  "logs": ["Publishing 3 file(s) from the persisted artifacts.", "Published at …"],
  "createdAt": "…", "finishedAt": "…"
}
```

> This endpoint is not enumerated in requirements `§4` but is needed to
> observe the async deploy lifecycle (`pending → deploying → …`).
> Resolved: implemented (§7).

### 3.4 `GET /preview/:deploymentId/*` — local deploy adapter (public)

Serves persisted artifacts for a `local`-target deployment. **Not tenant-scoped**: the unguessable `deploymentId` is the credential ("URL as capability", `§5`). Only resolves for deployments whose target is `local` and whose status is `succeeded`. An empty subpath serves `index.html`. Misses (unknown deployment, wrong target/status, missing file) return Fastify's plain 404, not the structured envelope — a documented exception to §1.4. Documented as a deliberate trade-off in the README.

## 4. Providers

### 4.1 `POST /providers/test` — validate connectivity (`§4`)

No tenant dimension (provider credentials are service-level, `§4`), but the `X-Owner-Id` header is still required for consistency and audit actor.

```jsonc
// request
{ "provider": "daytona" }
// success
{ "provider": "daytona", "ok": true, "latencyMs": 142 }
// failure
{ "error": { "code": "PROVIDER_ERROR",
             "message": "Daytona health check failed." } }
```

Performs a lightweight authenticated call (e.g. list sandboxes). An unknown provider name is `PROVIDER_NOT_CONFIGURED`; any adapter failure (bad credentials, network) is wrapped as `PROVIDER_ERROR` (`502`) so no raw adapter error leaks out.

### 4.2 `GET /meta` — capability discovery

Read-only listing of what this deployment can run: registered agent templates, enabled runtime providers and deploy targets (env-gated registries, so e.g. `daytona` only appears when its credentials are configured), and run defaults. Consumed by the web console ([ui.md](ui.md)) to populate its selects; equally useful to an upper-layer agent deciding what it may request. Like `/providers/test` it has no tenant dimension but sits in the tenant scope, keeping the owner header uniformly required on the JSON API.

```jsonc
{
  "agentTypes": ["claude-code", "stub"],
  "providers": ["local", "daytona"],
  "deployTargets": ["local", "cloudflare-pages"],
  "defaults": { "timeoutSeconds": 3600 }
}
```

## 5. Audit logs

### 5.1 `GET /audit-logs` — list the caller's audit records (`§4`)

Owner-scoped, paginated, newest first.

```jsonc
{
  "items": [
    { "id": "aud_…", "action": "run.created", "targetType": "run",
      "targetId": "run_…", "outcome": "success",
      "detail": null,                    // nullable structured extras (error code, provider, url)
      "createdAt": "…" }
  ],
  "limit": 20, "offset": 0, "total": 12
}
```

## 6. Endpoint summary

| Method | Path                         | Tenant-scoped | Purpose |
| :----- | :--------------------------- | :-----------: | :------ |
| POST   | `/runs`                      | ✅ | create run (async, idempotent) |
| GET    | `/runs`                      | ✅ | list runs |
| GET    | `/runs/:id`                  | ✅ | fetch run |
| GET    | `/runs/:id/logs`             | ✅ | cursor log polling |
| POST   | `/runs/:id/cancel`           | ✅ | cancel run |
| GET    | `/runs/:id/artifacts`        | ✅ | list artifact metadata |
| GET    | `/runs/:id/artifacts/*path`  | ✅ | stream one artifact |
| POST   | `/deployments`               | ✅ | deploy artifacts |
| GET    | `/deployments?runId=…`       | ✅ | list a run's deployments |
| GET    | `/deployments/:id`           | ✅ | deployment status |
| GET    | `/preview/:deploymentId/*`   | ❌ (URL-as-capability) | serve local deployment |
| POST   | `/providers/test`            | header required, no scoping | validate provider creds |
| GET    | `/meta`                      | header required, no scoping | capability discovery |
| GET    | `/audit-logs`                | ✅ | list audit records |
| GET    | `/healthz`                   | ❌ | liveness (bonus) |
| GET    | `/health`                    | ❌ | alias of `/healthz` |
| GET    | `/ui` (and `/` redirect)     | ❌ | web console ([ui.md](ui.md)) |

## 7. Open questions

All previously open questions are resolved in the implementation:

- **Deployment status endpoint** (`GET /deployments/:id`): resolved — implemented (§3.3) to observe the async lifecycle.
- **Async vs. sync deploy:** resolved — async-uniform. Every create returns `201 pending` and clients poll `GET /deployments/:id`, regardless of target, so both adapters share one contract.
- **Log entry timestamp format:** resolved — ISO-8601 strings in responses (stored as epoch ms).
