# Design Docs

Status: **accepted** (2026-07)

Technical design for **Agent Runner**, split by responsibility. These docs describe *how* the system is built; the *what* and *why* live in [../requirements.md](../requirements.md) and the two selection records ([runtime](../decisions/runtime-provider-selection.md), [deploy](../decisions/deploy-target-selection.md)).

Read [architecture.md](architecture.md) first — it is the entry point and links out to the rest.

## Map

- [architecture.md](architecture.md) — layering, module structure, source layout, technology stack, and the end-to-end request/run flow. **Start here.**
- [data-model.md](data-model.md) — storage split (SQLite + filesystem), Drizzle schema for every table, migrations, transactions, and the idempotency constraint.
- [api-design.md](api-design.md) — every HTTP endpoint, request/response shapes, the tenancy header, pagination, and the structured error envelope.
- [adapter-interfaces.md](adapter-interfaces.md) — the `RuntimeProvider` and `DeployAdapter` contracts, the local + cloud implementations, and how to add a new adapter.
- [run-lifecycle.md](run-lifecycle.md) — the run state machine, the in-process worker loop, the execution pipeline, and timeout / cancellation / cleanup / crash recovery.
- [security-and-observability.md](security-and-observability.md) — tenant isolation, the secrets boundary and log redaction, idempotency, the audit log, and the structured error catalogue.
- [ui.md](ui.md) — the single-page web console: visual system (dark, Spotify-derived), status color mapping, layout, components, and the polling interaction model.

## Technology stack (decided)

Fastify · SQLite via Drizzle ORM (`better-sqlite3`) · Zod · Vitest · Daytona (remote runtime) · Cloudflare Pages (cloud deploy). Rationale in [architecture.md](architecture.md) §2.

## Requirement coverage

Every requirement in `§2`–`§8` maps to a design section; most docs close with a requirement-coverage section (a table or a bullet list, e.g. adapter-interfaces.md §5). Cross-cutting items:

| Requirement area                | Primary doc |
| :------------------------------ | :---------- |
| Runtime provider interface (`§2`) | adapter-interfaces.md |
| Run model & lifecycle (`§3`)      | run-lifecycle.md, data-model.md |
| HTTP API (`§4`)                   | api-design.md |
| One-click deploy (`§5`)           | api-design.md, adapter-interfaces.md, run-lifecycle.md §8 |
| Production requirements (`§6`)    | security-and-observability.md, run-lifecycle.md |
| Technical/startup (`§7`)          | architecture.md §6 |
| Test coverage (`§8`)              | see below |

## Open questions (consolidated)

All open questions are resolved: each doc's own "Open questions" section records the outcome, and the decisions are collected in the [development plan](../plan.md)'s "Resolved design decisions" table.

## Status

All design docs are **accepted** (2026-07), matching the convention used by the selection records. Per the repo guide, if implementation later diverges, code is the source of truth and these docs are updated (or the mismatch flagged).
