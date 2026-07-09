# Repository-level Guide

## General

- Reply in the same language as the user.
- All documentation and code comments in the repository must be written in English.
- Think from first principles. Start from real requirements, code facts, and verification results; if the goal is unclear, discuss it with the user first.

## Code organization

- Split modules by responsibility, not by line count. A file is a candidate for splitting when it owns several unrelated concerns (a "reasons to change" smell); long but cohesive files (e.g. a single state machine, or a test module) are fine. Treat line count as a signal to look closer, never as the rule itself.

## Committing

- The commit message must follow Conventional Commit style, e.g. feat: allow provided config object to extend other configs.
- `pnpm check` (format check + lint + typecheck + tests) must pass before every commit. Note that `pnpm lint` alone does NOT verify formatting (eslint-config-prettier disables formatting rules in ESLint); use `pnpm format` to fix formatting issues.

## Documentation

Project docs live in `docs/`. This section is the top-level index — keep it in
sync when docs are added, removed, or change scope.

- `docs/requirements.md` — project scope and requirements: concepts (run /
  runtime / provider / deployment), provider adapter interface, run lifecycle,
  HTTP API, one-click deploy, production requirements, and test coverage
  expectations. The *what* and *why*.
- `docs/plan.md` — phased implementation checklist with the resolved design
  decisions (open questions locked to their recommended defaults).
- `docs/design/` — technical design (*how* it's built), split by
  responsibility. See `docs/design/README.md` for the sub-map; start with
  `docs/design/architecture.md`. Covers architecture, data model, API, adapter
  interfaces, run lifecycle, security & observability, and UI.
- `docs/decisions/` — decision records:
  - `runtime-provider-selection.md` — evaluation of remote sandbox backends
    (Cloudflare Sandbox, Daytona, Fly.io Machines, Modal, E2B) and why Daytona
    was chosen as the first real provider.
  - `deploy-target-selection.md` — evaluation of deploy targets (Local adapter,
    Cloudflare Pages, S3/R2, Fly.io, Modal) and why the Local adapter and
    Cloudflare Pages were chosen.

Reminder:

- If code and documentation disagree, generally treat the current code as the source of truth, then update the affected docs or flag the mismatch. Always tell the user when you find such an inconsistency.
