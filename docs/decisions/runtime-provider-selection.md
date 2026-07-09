# Runtime Provider Selection

Status: **accepted** (2026-07)

This document records the evaluation of remote sandbox/VM/container backends for the first real runtime provider, and the rationale for the decision. See [requirements.md](../requirements.md) §2 for what a provider must support.

## Context

The control plane is a locally runnable Node/TypeScript service (single-command startup, SQLite persistence, in-process worker loop). It needs at least one real remote runtime provider behind the `RuntimeProvider` adapter interface, alongside a local provider used for tests and the credential-free demo path.

## Decision criteria

In priority order:

1. **Callable from an arbitrary Node process.** The provider must expose a plain REST API or an SDK usable from any Node runtime. A provider whose SDK only works inside a specific hosting platform would dictate the control plane's architecture, which is backwards.
2. **Coverage of the adapter interface.** Native support for lifecycle (create/start/stop/destroy), exec, file upload/download, and logs. Missing capabilities must be emulatable (e.g. file transfer via exec), but native APIs keep the adapter thin and the adapter boundary legible.
3. **Low evaluation friction.** Free tier without a credit card, simple API-key auth, fast sandbox startup — anyone reviewing the project should be able to exercise the real cloud path cheaply.
4. **TypeScript-first SDK**, matching the project stack.
5. **Preview URL support** (optional capability in the adapter interface; native support is a bonus).

## Candidates

The table below summarises how each candidate fares against the five decision criteria before the detailed write-ups.

| Provider | Criterion 1: Callable from Node | Criterion 2: Adapter coverage | Criterion 3: No credit card / free tier | Criterion 4: TS-first SDK | Criterion 5: Preview URL | Verdict |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| Daytona | ✅ Any Node process | ✅ Native | ✅ $200, no card | ✅ | ✅ `getPreviewLink` | **Selected** |
| E2B | ✅ Any Node process | ✅ Native | ✅ $100, no card | ✅ | ✅ `getHost` (host only, no `https://`) | **Viable alternate** |
| Blaxel | ✅ Any Node process | ✅ Native | ✅ $200, no card | ✅ | ✅ `createPreviewUrl` | **Viable alternate** |
| Fly.io Machines | ✅ Plain REST API | ⚠️ Exec emulation | ❌ Credit card required | ⚠️ REST only | ❌ | **Deferred** |
| Modal Sandboxes | ⚠️ Requires Modal App | ✅ Native | ✅ | ⚠️ Beta JS SDK | ❌ | **Deferred (high friction)** |
| Cloudflare Sandbox SDK | ❌ Workers-only | ✅ Native | ✅ | ✅ | ✅ `exposePort` | **Deferred (architecture constraint)** |

### [Daytona](https://www.daytona.io/docs/en/) — **selected**

Purpose-built sandbox infrastructure for AI agents; matches every criterion:

- Plain API-key auth; the TypeScript SDK runs in any Node process (`new Daytona({ apiKey })`).
- Near-isomorphic to the adapter interface: sandbox create/delete, `process.executeCommand` (exec), native `fs.uploadFile` / `fs.downloadFile` (no exec+base64 emulation needed), built-in git clone, and `getPreviewLink(port)` covering the optional runtime-preview capability.
- $200 free compute credits, no credit card, per-second billing, ~90 ms sandbox startup, sensible default sandbox size (1 vCPU / 1 GB).
- TypeScript SDK is first-class (alongside Python).

Known risk: as of June 2026, Daytona's core development moved to a private codebase (the public repo is frozen but remains licensed for use). The hosted service and SDKs are unaffected; the risk is vendor-shaped, and is exactly what the adapter boundary exists to contain.

### [E2B](https://e2b.dev/docs) — viable alternate, not selected

Same category as Daytona (agent-sandbox platform, TypeScript SDK, free tier) and would also satisfy the criteria. Both offer a free tier without a credit card ($100 one-time credits for E2B vs $200 for Daytona).

However, Daytona was selected over E2B for three specific technical reasons:
1. **Runtime Limits:** E2B's free tier hard-caps sandbox runtime at 1 hour, whereas Daytona offers unlimited runtime, which is crucial for long-running agents or background tasks.
2. **Preview URL ergonomics:** Daytona's `getPreviewLink(port)` returns a fully-formed `https://` URL ready to use. E2B's `sandbox.getHost(port)` returns a bare host (e.g. `3000-abc123.e2b.app`) that is publicly accessible but requires the adapter to prepend `https://` before returning it. A minor difference, but it means the adapter is not a pure pass-through.
3. **Git Integration:** Daytona has built-in Git workspace initialization. E2B requires manually executing `sandbox.git.clone` and handling credentials, adding another layer of orchestration to the adapter.

Either could replace the other behind the adapter, but Daytona's API surface maps more directly to the project's requirements out of the box.

### [Blaxel](https://docs.blaxel.ai/Sandboxes/Overview) — viable alternate, not selected

A strong alternative in the same category as Daytona and E2B. It features an extremely fast cold start (~25ms resume from standby), a first-class TypeScript SDK, and a generous free tier ($200 credits, no credit card). Its SDK methods (`process.exec`, `fs.writeFile`, `fs.readFile`) map cleanly to the adapter interface, and it supports preview URLs via a separate `createPreviewUrl(port)` call.

However, Daytona was selected over Blaxel for two reasons:
1. **No built-in Git integration:** Unlike Daytona, Blaxel has no native `git clone` SDK method. Cloning a repo requires executing `git clone` via `process.exec`, which is functionally equivalent to the Fly.io emulation path and makes the adapter less thin.
2. **Newer platform, less proven:** Blaxel is a newer entrant (SDK still at v0.1.x) and its Volumes feature is in private preview, making it a higher-risk first provider than Daytona.

If Daytona's private-codebase risk materialises, Blaxel is the most direct drop-in replacement — the adapter changes would be minimal.

### [Fly.io Machines](https://fly.io/docs/machines/api/) — deferred (documented extension path)

A clean architectural fit (plain REST API; microVM lifecycle maps one-to-one onto create/start/stop/destroy), but noticeably more integration work: no native file API (upload/download must be emulated by piping base64-encoded content through `exec`, e.g. `echo <b64> | base64 -d > /path/to/file`; fragile for binary files, error-prone with shell escaping, and hard to debug), logs require NATS or polling, an app must be created before machines, and a credit card is required — failing criterion 3. It is the worked example in the "adding a provider" guide, since it demonstrates the exec-based file-transfer technique that any exec-only backend needs.

### [Modal Sandboxes](https://modal.com/docs/guide/sandboxes) — deferred (high friction)

Strong sandbox primitives with a JavaScript/TypeScript SDK that is now in beta (as of late 2025) and covers Sandbox creation, `exec`, and Volume mounts. However, the SDK is still working towards feature parity with the Python client — defining Modal Functions remains Python-only, and the JS SDK is explicitly described as secondary. More critically, Modal requires all Sandbox usage to be anchored to a **deployed Modal App** (`App.lookup` or `App.fromName`), meaning the caller must have a Modal deployment context even for ad-hoc sandbox creation. This couples the control plane to Modal's app model in a way that the other providers do not, adding friction that outweighs the SDK improvements.

A `ModalAdapter` could be implemented behind the same `RuntimeProvider` interface if the App-coupling constraint is acceptable in a future deployment context (e.g. if the control plane itself runs as a Modal Function).

### [Cloudflare Sandbox SDK](https://developers.cloudflare.com/sandbox/) — deferred (architecture constraint)

The product surface fits well (git checkout, exec, file management, code interpreter, `exposePort` previews). The blocker is criterion 1: the SDK has no standalone REST API. It is built on Workers + Durable Objects + Containers — `getSandbox(env.Sandbox, ...)` takes a Durable Object binding, so the caller must itself be a Worker deployed on (or emulated by) the Cloudflare platform, with Wrangler and Docker required even for local dev.

Adopting it would force one of:

- moving the entire control plane into the Workers runtime (SQLite → D1, different process model, startup becomes `wrangler dev` + Docker), which conflicts with the local-first architecture and the local provider path; or
- deploying a thin proxy Worker that the local control plane calls over HTTP. This would require writing and maintaining a separate Worker script that wraps the `Sandbox` Durable Object, exposing its methods (exec, readFile, writeFile) via a custom REST API, and securing it with custom authentication. This adds an extra network hop, deployment complexity, and auth overhead.

Neither is justified for a first provider. A `CloudflareAdapter` could be added behind the same `RuntimeProvider` interface if the control plane is ever deployed on Cloudflare Workers, or if a proxy Worker is deemed worth maintaining.

## Decision

- **Local provider** (subprocess + temp workspace): default for tests and the demo path.
- **Daytona**: the real remote provider, validated via `POST /providers/test`.

## Consequences

- The Daytona adapter stays thin (mostly one SDK call per interface method), which keeps the adapter boundary easy to audit and makes the interface a realistic template for future providers.
- The optional preview capability gets a real implementation (`getPreviewLink`) rather than remaining theoretical.
- Anyone evaluating the cloud path needs only a free Daytona API key; the full test suite and demo remain runnable with no credentials at all via the local provider.
- **Artifact persistence boundary:** Since Daytona sandboxes (and most others) are ephemeral by default, the adapter's `downloadFile` capability must be actively invoked by the orchestration layer to pull artifacts out of the sandbox and persist them locally *before* the runtime is destroyed, fulfilling the persistence requirement in §3.2.
- **The `RuntimeProvider` interface is provider-agnostic.** Every candidate listed above — including Cloudflare and Modal — can be added by creating a new adapter file that implements the interface. No changes to the orchestration layer, API layer, or database schema are required.

## Post-verification notes (2026-07)

Constraints discovered during live verification of the implemented adapter, not known at selection time:

- **Tier-restricted sandbox egress.** Daytona firewalls sandbox outbound traffic per billing tier: "essential services" (git hosts, package registries, `api.anthropic.com`, …) are always reachable; all other domains are reset at the TLS handshake, and Tier 1/2 organizations cannot override the policy per sandbox. Agents that call non-whitelisted endpoints (e.g. custom LLM relays) need Tier 3+ or a Daytona whitelist request. Details in [adapter-interfaces.md §2.2](../design/adapter-interfaces.md). This does not change the selection — the affected criterion (low evaluation friction) still holds for the stub agent and for whitelisted LLM APIs — but it is a real limitation for arbitrary-endpoint workloads.
- **Sandbox default directory is the user's non-empty home**, so the adapter provisions a dedicated per-run workspace to satisfy the executor's empty-workspace contract (adapter-interfaces §2, "Workspace contract").
