# UI Design (Console)

Status: **accepted** (2026-07)

Visual and interaction design for the Agent Runner web console — a single-page HTML app (no framework, no build step) served by Fastify and driven entirely by the public HTTP API ([api-design.md](api-design.md)). The visual language is adapted from a Spotify-style dark design system; this doc records the adapted tokens and how that language maps onto a runtime console.

## 1. Principles

- **The console is a thin API client.** Every piece of state on screen comes from the same endpoints an agent would call. No private endpoints, no server-rendered state. This keeps the UI an honest demonstration of the agent-facing API.
- **Dark canvas, content forward.** Spotify keeps the chrome recessive so album art carries the page; here, *logs and status* are the artwork. The chrome stays near-black and quiet; the log stream and status transitions are the most alive elements.
- **Green means "live", nothing else.** The accent green is reserved for active/forward states: a `running` run, the live log tail indicator, the primary Create/Deploy actions. It never appears on passive text, headers, or card backgrounds — that would destroy the signal.
- **Zero dependencies.** One HTML file, vanilla JS, CSS custom properties. Polling (not websockets) against the existing poll-friendly API.

## 2. Color system

Base palette (taken directly from the reference system):

| Token | Value | Use |
| :---- | :---- | :-- |
| `--canvas` | `#121212` | page background |
| `--surface-1` | `#1A1A1A` | sidebar, bottom bar |
| `--surface-2` | `#282828` | cards, row hover, log panel |
| `--surface-3` | `#333333` | inputs, secondary hover |
| `--border` | `#3E3E3E` | structural dividers |
| `--ink` | `#FFFFFF` | primary text (run ids, titles) |
| `--ink-muted` | `#A7A7A7` | metadata (timestamps, owner, provider) |
| `--accent` | `#1DB954` | live/active states + primary actions |
| `--accent-hover` | `#1ED760` | hover on accent elements |
| `--on-accent` | `#000000` | text/icons on accent fills |
| `--error` | `#F15E6C` | failure states |
| `--warn` | `#D4AF37` | attention states (timeout, provisioning) |

### 2.1 Run status mapping

Status is the console's core signal; each state gets a fixed badge color and the mapping is the UI's equivalent of the state machine table ([run-lifecycle.md](run-lifecycle.md)):

| Status | Color | Treatment |
| :----- | :---- | :-------- |
| `queued` | `--ink-muted` | outline badge |
| `provisioning` | `--warn` | outline badge |
| `running` | `--accent` | filled badge + animated "equalizer" bars (the only animated element) |
| `succeeded` | `--accent` | outline badge (green outline, not fill — fill is reserved for *live*) |
| `failed` | `--error` | filled badge |
| `cancelled` | `--ink-muted` | filled muted badge |
| `timed_out` | `--warn` | filled badge |

Deployment statuses reuse the same ramp: `pending` → muted, `deploying` → warn, `succeeded` → green outline, `failed` → error.

## 3. Typography

Font stack: `Circular, CircularSp, Helvetica Neue, Arial, sans-serif` for UI chrome; `ui-monospace, SFMono-Regular, Menlo, monospace` for logs, run ids, and any API-literal values (status strings, error codes).

- **Display** (selected run header, mono): 30px, weight 700, −0.03em
- **Pane header** (view titles: run list, Audit, Providers): 24px, weight 700, −0.03em
- **Title** (section headers, card labels): 16px, weight 700
- **Body** (metadata, form labels): 14px, weight 400
- **Caption** (timestamps, byte counts, seq numbers): 12px, `--ink-muted`
- **Log lines**: 12px monospace, line-height 1.6

Density is earned, not assumed: list rows are compact (§5), whitespace is spent on the run detail header and the log panel.

## 4. Layout

Desktop-first three-region layout (the console is a reviewer/operator tool; mobile only needs to not break):

```
┌────────────┬──────────────────────────────────────┐
│  sidebar   │  main content                        │
│  (240px)   │  run list ⟷ run detail               │
│            │                                      │
├────────────┴──────────────────────────────────────┤
│  active-run bar (64px, fixed bottom)              │
└───────────────────────────────────────────────────┘
```

- **Sidebar** (`--surface-1`, 240px): product name, nav (Runs / Audit / Runtime providers — the providers view offers a per-provider Test button and renders the test results as a log), and the **owner-id switcher** — an input pinned at the bottom that sets the `X-Owner-Id` header for every request. Switching owner visibly filters everything; this is the tenant-isolation demo surface. Deployments have no top-level view: the API exposes no list endpoint (by design — `POST /deployments` + `GET /deployments/:id` is the agent-facing contract), so deployments render inside the run detail, and the console remembers the deployment ids it created in `localStorage` (keyed by owner + run).
- **Main content** (`--canvas`): a master–detail split. Run list on the left of the pane (or full-width with detail replacing it on narrow widths), selected run detail on the right.
- **Active-run bar** (fixed bottom, `--surface-1`, 64px) — the Now Playing adaptation: whenever a non-terminal run exists, the bar shows it: run id + agent type on the left, status badge + elapsed time center, Cancel button right. Clicking it opens the run detail. Hidden when nothing is live.

## 5. Components

**Run row** (track-row adaptation, 48px height):

- Left: status dot/badge (fixed 90px column)
- Center: run id (mono, white) over `agentType · provider` (caption, muted)
- Right: relative created-at; terminal rows show relative finished-at instead (no duration)
- Hover: background `--surface-2`; a `running` row shows the equalizer bars next to the id (green, animated)

**Run detail header** (playlist-header adaptation):

- Run id at display scale + status badge
- Meta line: owner, agent type, provider, timeout, created/started/finished
- Action row: **Cancel** (outline pill, only while cancellable) and **Deploy** (accent pill, only when `succeeded`) — the accent-filled Deploy button is the "play button" of the page: black icon/text on green, `--accent-hover` on hover

**Log panel**:

- `--surface-2` card, monospace lines, `seq` numbers in `--ink-muted` gutter, stderr lines tinted `--warn` (many CLIs write non-error status output to stderr, so it is not rendered as error-red), `agent` lines (the agent's own stdout — its answer) marked with a `--accent` left bar and a faint accent background tint
- Polls `GET /runs/:id/logs` incrementally by `seq` while the run is live; auto-scrolls to bottom unless the user has scrolled up (sticky-follow)
- A small green "live" dot pulses while polling a non-terminal run

**Changes diff viewer**: when the run collected a `changes.patch` artifact, the detail view fetches it, parses the unified diff client-side, and renders an inline per-file view — each file a collapsible section with +/− line stats and colored added/removed lines. `changes.patch` is excluded from the plain artifacts list (the viewer *is* its rendering).

**Artifacts list**: a collapsible tree grouped by top-level directory — root-level files are listed directly and sorted first; each directory is a toggle header that expands to its rows (path, size, download button). Download calls the streaming endpoint via `fetch` (a plain `<a href>` cannot carry the `X-Owner-Id` header) and saves the response as a blob.

**Deployment card**: target, status badge, error details when failed (structured error envelope rendered as code), and the **preview URL** as a prominent link when succeeded. For `cloudflare-pages` deploys the card also derives and shows the **stable** project URL (drop the per-deployment hash label from `<hash>.<project>.pages.dev`); local previews are per-deployment by design and get no stable variant.

**Deploy form** (on a `succeeded` run): a deploy-target `<select>` populated from `GET /meta` plus the Deploy button. The console never sends an `artifactPath` — the server infers the publish root from the run's collected artifacts (run-lifecycle §8). Before posting, a **pre-flight check** catches runs with zero artifacts and shows a `NO_ARTIFACTS` toast instead of letting the deploy fail after a round-trip.

**Error toast**: any failed API call renders the structured error envelope as a toast — the `code` in mono error-red, the `message` as text, and `details` (when present) as muted JSON. Auto-dismisses after a few seconds.

**Create-run form**: inline collapsible card on `--surface-2`; inputs on `--surface-3`. Fields mirror `POST /runs` exactly: repo URL + ref, agent type and provider (`<select>`s populated from `GET /meta`, so env-gated cloud options only appear when actually enabled), prompt (textarea), timeout, plain env vars (a `.env`-format textarea — `KEY=VALUE` per line, paste-friendly), **secret refs** as a chip input (names only, Enter/comma to add — the API never accepts secret *values*; they live in the server's process env, which the form states explicitly, making the secrets boundary visible), artifact paths (comma-separated workspace paths collected on finish; left empty, the default is the **whole workspace** — filtered — plus a generated `changes.patch` of the agent's diff, and the form hint says so), and an optional idempotency key. Submit is an accent pill. The form ships **demo prefills**: a repo URL, default env vars (`ANTHROPIC_BASE_URL` / `ANTHROPIC_MODEL`), a prefilled `ANTHROPIC_AUTH_TOKEN` secret chip, and `claude-code` as the preferred agent type when available.

**Audit table**: caption-density table of `action · target · outcome · detail · at`, newest first (no owner column — the view is already owner-scoped by the switcher).

## 6. Motion & interaction

- Durations 100–200ms, `cubic-bezier(0.4, 0, 0.2, 1)`; nothing decorative.
- The **only** looping animation is the equalizer on `running` rows and the live-log dot. Both are replaced by static icons under `prefers-reduced-motion`.
- Status badge changes swap instantly (no fade) — state transitions are the product; they should feel mechanical and trustworthy, not soft.
- Polling cadence: run list 2s; audit view 5s while open; selected run + logs 1s while non-terminal. A terminal run keeps polling only while a deployment is still pending/deploying or artifact collection is still settling — collection trails the terminal transition (run-lifecycle §3), so the pane refetches artifacts until the run's `artifactsCollectedAt` is non-null (the server's "artifact list is final" stamp). Runs that predate the field never get stamped; a run finished more than 15 minutes ago is treated as settled instead of polling forever. Then polling stops. While settling, a warn-tone "collecting artifacts" pill sits next to the status badge and the Artifacts section shows a dashed warn notice box ("Collecting artifacts from the runtime…"), so a terminal run with an empty list is never read as "succeeded but produced nothing"; deploying during this window is rejected client-side with an "artifacts still collecting" toast rather than the misleading no-artifacts one.

## 7. Accessibility

- White on canvas 18.1:1 (AAA); muted `#A7A7A7` on canvas 5.9:1 (AA) — muted is used for metadata only, never for essential values.
- Green is never used for body text; status semantics are always carried by the badge *label* (the literal API status string), not by color alone.
- Focus: 2px white outline on all interactive elements.
- All controls are real `<button>`/`<a>`/`<input>` elements; the page is usable with keyboard only.

## 8. Serving

The console is served by the existing Fastify app at `GET /ui` (with `GET /` redirecting to it), registered in the **public** scope — the page itself needs no tenancy header; every API call it makes attaches `X-Owner-Id` from the sidebar switcher. The HTML file lives next to the route module and is read from disk per request (same pattern as the stub-agent source), so it works under the tsx-from-`src` run model with no build step.

## 9. Non-goals (v1)

- No client-side routing/framework, no build step, no npm dependencies.
- No auth beyond the owner-id header (matches API `§1.1`).
- No log search/filter. No general artifact preview rendering — artifacts are download-only, with one exception: the inline Changes viewer renders `changes.patch` as a parsed diff (§5).
- Not a replacement for the demo script: the script remains the scriptable, agent-facing proof of the same flows.
