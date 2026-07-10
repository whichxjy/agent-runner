/**
 * End-to-end demo (docs/requirements.md §"local/demo path", plan Phase 8).
 *
 * Drives the whole control plane through one real run: create → provision →
 * clone a real GitHub repo → run the agent → collect artifacts → deploy →
 * fetch the published preview. Along the way it asserts the guarantees that
 * are easy to claim and hard to prove: idempotent replay, cross-tenant
 * isolation, and secret redaction in logs and artifacts. Any failed assertion exits non-zero,
 * so `pnpm demo` doubles as a smoke test.
 *
 * ── Default: zero credentials ───────────────────────────────────────────────
 * With no flags it boots the real stack in-process on an ephemeral port, using
 * the credential-free LocalProvider (subprocess sandbox), the `stub` agent, and
 * the LocalDeployAdapter (preview served over HTTP). Nothing but Node, git, and
 * network access to clone the public repo is required — this is the path that
 * must pass on a machine with no cloud accounts.
 *
 * ── Optional switches ───────────────────────────────────────────────────────
 *   --base-url <url>   Drive an already-running server instead of booting one.
 *   --repo <url>       Source repo to clone (default octocat/Hello-World).
 *   --ref <branch>     Branch/tag to clone.
 *   --provider <name>  Runtime provider (default local; e.g. daytona).
 *   --deploy <name>    Deploy target (default local; e.g. cloudflare-pages).
 *   --agent <type>     Agent type (default stub; e.g. claude-code).
 * Cloud switches are gated on the server actually offering that provider/target
 * (env-configured); when it does not, the demo falls back to the local path and
 * prints a notice rather than failing.
 */

import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/api/app.js";
import { buildAgentTemplates } from "../src/config/agent-templates.js";
import { loadConfig } from "../src/config/env.js";
import { buildDeployRegistry } from "../src/adapters/deploy/registry.js";
import { buildProviderRegistry } from "../src/adapters/runtime/registry.js";
import { readStubAgentSource } from "../src/adapters/runtime/stub-agent-source.js";
import { executeDeployment } from "../src/core/deployments/deploy-executor.js";
import { Worker, recoverInFlightRuns } from "../src/core/runs/worker.js";
import { createArtifactStore } from "../src/storage/artifact-store.js";
import { createDatabase } from "../src/storage/db.js";
import { applyMigrations } from "../src/storage/migrate.js";
import type { ExecutorDeps } from "../src/core/runs/executor.js";
import type { FastifyInstance } from "fastify";

// ── CLI args ─────────────────────────────────────────────────────────────────

interface Args {
  baseUrl?: string;
  repo: string;
  ref?: string;
  provider: string;
  deploy: string;
  agent: string;
}

function parseArgs(argv: string[]): Args {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg?.startsWith("--")) {
      const key = arg.slice(2);
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`Missing value for --${key}`);
      }
      flags.set(key, value);
      i += 1;
    }
  }
  return {
    baseUrl: flags.get("base-url"),
    repo: flags.get("repo") ?? "https://github.com/octocat/Hello-World",
    ref: flags.get("ref"),
    provider: flags.get("provider") ?? "local",
    deploy: flags.get("deploy") ?? "local",
    agent: flags.get("agent") ?? "stub",
  };
}

// ── Tiny console helpers ───────────────────────────────────────────────────────

const log = (msg = "") => process.stdout.write(`${msg}\n`);
const step = (title: string) => log(`\n\x1b[1m▶ ${title}\x1b[0m`);
const info = (msg: string) => log(`  ${msg}`);

let assertionsPassed = 0;
function check(cond: boolean, msg: string): void {
  if (!cond) {
    log(`\x1b[31m  ✗ ${msg}\x1b[0m`);
    throw new Error(`Assertion failed: ${msg}`);
  }
  assertionsPassed += 1;
  log(`\x1b[32m  ✓ ${msg}\x1b[0m`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── HTTP client ────────────────────────────────────────────────────────────────

interface ApiResult<T> {
  status: number;
  body: T;
}

function makeClient(baseUrl: string) {
  async function request<T>(
    method: string,
    path: string,
    opts: {
      body?: unknown;
      ownerId?: string;
      idempotencyKey?: string;
    } = {},
  ): Promise<ApiResult<T>> {
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (opts.ownerId) headers["x-owner-id"] = opts.ownerId;
    if (opts.idempotencyKey) headers["idempotency-key"] = opts.idempotencyKey;
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    const body = text ? (JSON.parse(text) as T) : (undefined as T);
    return { status: res.status, body };
  }
  return { request };
}

// ── In-process boot (default path) ─────────────────────────────────────────────

interface BootedServer {
  baseUrl: string;
  close(): Promise<void>;
}

/** Reserve a free ephemeral port by briefly binding one, then releasing it. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      if (address && typeof address === "object") {
        const { port } = address;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error("could not determine free port")));
      }
    });
  });
}

/**
 * Boot the real composition root (mirrors src/index.ts) on an ephemeral port
 * with a throwaway data dir. `PUBLIC_BASE_URL` is pinned to the bound port so
 * local preview links resolve against the same server the demo talks to.
 */
async function bootInProcess(): Promise<BootedServer> {
  const port = await freePort();
  const host = "127.0.0.1";
  const publicBaseUrl = `http://${host}:${port}`;
  const dataDir = await mkdtemp(join(tmpdir(), "agent-runner-demo-"));

  const config = loadConfig({
    ...process.env,
    NODE_ENV: process.env.NODE_ENV ?? "development",
    HOST: host,
    PORT: String(port),
    DATA_DIR: dataDir,
    PUBLIC_BASE_URL: publicBaseUrl,
  });

  const database = createDatabase(config.storage.dataDir);
  applyMigrations(database.db);

  const providers = buildProviderRegistry(config);
  const deployRegistry = buildDeployRegistry(config);
  const artifactStore = createArtifactStore(config.storage.dataDir);
  const templates = buildAgentTemplates(config.agents.templateOverrides);

  const executorDeps: ExecutorDeps = {
    db: database.db,
    artifactStore,
    templates,
    stubAgentSource: await readStubAgentSource(),
    redactionMinLength: config.redaction.minLength,
  };

  await recoverInFlightRuns(database.db, providers);
  const worker = new Worker(database.db, providers, executorDeps);
  worker.start();

  const app: FastifyInstance = buildApp(
    {
      db: database.db,
      config,
      providers,
      deployRegistry,
      artifactStore,
      templates,
      onRunCreated: () => worker.nudge(),
      onRunCancelled: (run) => worker.cancel(run.id),
      onDeploymentCreated: (deployment) => {
        void executeDeployment(
          { db: database.db, deployRegistry, artifactStore },
          deployment,
        );
      },
    },
    { logger: false },
  );

  await app.listen({ port, host });

  return {
    baseUrl: publicBaseUrl,
    async close() {
      await worker.stop();
      await app.close();
      database.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

// ── Response shapes (only the fields the demo reads) ───────────────────────────

interface Meta {
  agentTypes: string[];
  providers: string[];
  deployTargets: string[];
}
interface Run {
  id: string;
  status: string;
  errorCode: string | null;
  errorMessage: string | null;
  artifactsCollectedAt: string | null;
}
interface LogEntry {
  seq: number;
  stream: string;
  content: string;
}
interface Logs {
  entries: LogEntry[];
  runStatus: string;
}
interface ArtifactItem {
  path: string;
  size: number;
  contentType: string;
}
interface Artifacts {
  items: ArtifactItem[];
}
interface Deployment {
  id: string;
  status: string;
  url: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}
interface AuditItem {
  action: string;
}
interface Paginated<T> {
  items: T[];
}

const RUN_TERMINAL = new Set(["succeeded", "failed", "cancelled", "timed_out"]);
const DEPLOY_TERMINAL = new Set(["succeeded", "failed"]);

const OWNER = "demo-owner";
const INTRUDER = "intruder-owner";
const SECRET_REF = "ANTHROPIC_AUTH_TOKEN";
const PROMPT =
  "Write a static web page (index.html) that introduces this repository.";

// ── Main flow ──────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const inProcess = args.baseUrl === undefined;

  // Secret redaction is only provable when we control the value the server
  // resolves. In-process we set it ourselves; against an external server we can
  // only prove it if the operator exported the same token into this process.
  const secretValue =
    process.env[SECRET_REF] ??
    `sk-demo-doNotUse-${randomBytes(12).toString("hex")}`;
  let proveRedaction = false;
  if (inProcess) {
    process.env[SECRET_REF] = secretValue;
    proveRedaction = true;
  } else if (process.env[SECRET_REF]) {
    proveRedaction = true;
  }

  step("Configuration");
  info(`mode:     ${inProcess ? "in-process (booting server)" : "remote"}`);
  info(`repo:     ${args.repo}${args.ref ? ` @ ${args.ref}` : ""}`);
  info(`provider: ${args.provider}`);
  info(`agent:    ${args.agent}`);
  info(`deploy:   ${args.deploy}`);

  const server = inProcess ? await bootInProcess() : undefined;
  const baseUrl = server?.baseUrl ?? args.baseUrl!;
  const { request } = makeClient(baseUrl);
  info(`baseUrl:  ${baseUrl}`);

  try {
    // ── Capabilities: resolve cloud switches against what the server offers ──
    step("Capabilities (GET /meta)");
    const meta = await request<Meta>("GET", "/meta", { ownerId: OWNER });
    check(meta.status === 200, "GET /meta returns 200");
    info(`agentTypes:    ${meta.body.agentTypes.join(", ")}`);
    info(`providers:     ${meta.body.providers.join(", ")}`);
    info(`deployTargets: ${meta.body.deployTargets.join(", ")}`);

    const provider = resolveChoice(
      "provider",
      args.provider,
      meta.body.providers,
      "local",
    );
    const deployTarget = resolveChoice(
      "deploy target",
      args.deploy,
      meta.body.deployTargets,
      "local",
    );
    let agentType = args.agent;
    if (agentType === "claude-code" && !process.env[SECRET_REF]) {
      info(`agent "claude-code" needs ${SECRET_REF}; falling back to "stub".`);
      agentType = "stub";
    }
    // A non-stub agent needs its own credentials; only the stub proves redaction
    // via the injected demo secret.
    const useSecret = proveRedaction && agentType === "stub";

    // ── Provider reachability ────────────────────────────────────────────────
    step(`Provider check (POST /providers/test → ${provider})`);
    const test = await request<{ ok: boolean; latencyMs: number }>(
      "POST",
      "/providers/test",
      { ownerId: OWNER, body: { provider } },
    );
    check(
      test.status === 200 && test.body.ok === true,
      "provider is reachable",
    );
    info(`latency: ${test.body.latencyMs}ms`);

    // ── Create the run (202) ─────────────────────────────────────────────────
    step("Create run (POST /runs)");
    const idempotencyKey = `demo-${randomBytes(6).toString("hex")}`;
    const runBody = {
      source: { repoUrl: args.repo, ...(args.ref ? { ref: args.ref } : {}) },
      agentType,
      prompt: PROMPT,
      provider,
      // Prove log redaction non-vacuously: the stub echoes the resolved secret
      // to stdout (STUB_ECHO_ENV), and we assert it never lands in the logs.
      env: useSecret ? { STUB_ECHO_ENV: SECRET_REF } : {},
      secretRefs: useSecret ? [SECRET_REF] : [],
    };
    const created = await request<Run>("POST", "/runs", {
      ownerId: OWNER,
      idempotencyKey,
      body: runBody,
    });
    check(created.status === 202, "first POST /runs returns 202 (new run)");
    const runId = created.body.id;
    info(`runId: ${runId}`);

    // ── Idempotent replay (200, same id) ─────────────────────────────────────
    step("Idempotency replay (same Idempotency-Key)");
    const replay = await request<Run>("POST", "/runs", {
      ownerId: OWNER,
      idempotencyKey,
      body: runBody,
    });
    check(replay.status === 200, "replayed POST /runs returns 200 (not 202)");
    check(replay.body.id === runId, "replay returns the same run id");

    // ── Cross-tenant isolation (404) ─────────────────────────────────────────
    step("Tenant isolation (GET as a different owner)");
    const intruder = await request<unknown>("GET", `/runs/${runId}`, {
      ownerId: INTRUDER,
    });
    check(intruder.status === 404, "cross-tenant GET /runs/:id returns 404");

    // ── Poll to a terminal state ─────────────────────────────────────────────
    step("Run lifecycle (poll GET /runs/:id)");
    const finalRun = await pollRun(request, runId);
    check(
      finalRun.status === "succeeded",
      `run reached "succeeded" (was "${finalRun.status}"${
        finalRun.errorMessage ? `: ${finalRun.errorMessage}` : ""
      })`,
    );

    // ── Logs + redaction ─────────────────────────────────────────────────────
    step("Logs (GET /runs/:id/logs)");
    const logs = await request<Logs>("GET", `/runs/${runId}/logs`, {
      ownerId: OWNER,
    });
    check(logs.status === 200, "GET /runs/:id/logs returns 200");
    const logText = logs.body.entries.map((e) => e.content).join("\n");
    info(`captured ${logs.body.entries.length} log line(s)`);
    for (const entry of logs.body.entries) {
      log(`    \x1b[2m[${entry.stream}] ${entry.content}\x1b[0m`);
    }
    if (useSecret) {
      check(
        !logText.includes(secretValue),
        "raw secret value never appears in logs",
      );
      check(
        logText.includes("[REDACTED]"),
        "logs contain the [REDACTED] placeholder",
      );
    } else {
      info("secret redaction proof skipped (no controlled secret this run)");
    }

    // ── Artifacts ────────────────────────────────────────────────────────────
    step("Artifacts (GET /runs/:id/artifacts)");
    const artifacts = await request<Artifacts>(
      "GET",
      `/runs/${runId}/artifacts`,
      { ownerId: OWNER },
    );
    check(artifacts.status === 200, "GET /runs/:id/artifacts returns 200");
    const paths = artifacts.body.items.map((a) => a.path);
    info(`collected: ${paths.join(", ")}`);
    check(paths.includes("index.html"), "artifacts include index.html");
    check(paths.includes("result.json"), "artifacts include result.json");
    if (agentType === "stub") {
      check(
        paths.includes("changes.patch"),
        "artifacts include the changes.patch diff",
      );
    }

    // Fetch one artifact to prove the streaming download works, and that the
    // secret was not persisted into an artifact either.
    const resultRes = await fetch(
      `${baseUrl}/runs/${runId}/artifacts/result.json`,
      { headers: { "x-owner-id": OWNER } },
    );
    const resultText = await resultRes.text();
    check(
      resultRes.status === 200,
      "GET /runs/:id/artifacts/result.json returns 200",
    );
    if (useSecret) {
      check(
        !resultText.includes(secretValue),
        "raw secret value never appears in artifacts",
      );
    }

    // ── Deploy ────────────────────────────────────────────────────────────────
    step(`Deploy (POST /deployments → ${deployTarget})`);
    const deployCreate = await request<Deployment>("POST", "/deployments", {
      ownerId: OWNER,
      body: { runId, deployTarget },
    });
    check(
      deployCreate.status === 201,
      "POST /deployments returns 201 (pending)",
    );
    const deploymentId = deployCreate.body.id;
    info(`deploymentId: ${deploymentId}`);

    const deployment = await pollDeployment(request, deploymentId);
    check(
      deployment.status === "succeeded",
      `deployment reached "succeeded" (was "${deployment.status}"${
        deployment.errorMessage ? `: ${deployment.errorMessage}` : ""
      })`,
    );
    check(Boolean(deployment.url), "deployment has a preview URL");
    info(`preview: ${deployment.url}`);

    // ── Fetch the published preview ────────────────────────────────────────────
    step("Preview (GET the published page)");
    const previewRes = await fetch(deployment.url!);
    const previewHtml = await previewRes.text();
    check(previewRes.status === 200, "preview URL serves 200");
    check(
      previewHtml.includes(PROMPT),
      "published page contains the prompt text",
    );

    // ── Audit trail ─────────────────────────────────────────────────────────────
    step("Audit trail (GET /audit-logs)");
    const audit = await request<Paginated<AuditItem>>("GET", "/audit-logs", {
      ownerId: OWNER,
    });
    check(audit.status === 200, "GET /audit-logs returns 200");
    const actions = audit.body.items.map((a) => a.action);
    info(`actions: ${actions.join(", ")}`);
    check(actions.includes("agent.started"), "audit records agent.started");
    check(
      actions.includes("runtime.destroyed"),
      "audit records runtime.destroyed",
    );
    check(
      actions.includes("deployment.created"),
      "audit records deployment.created",
    );

    log(
      `\n\x1b[32m\x1b[1m✔ Demo complete — ${assertionsPassed} checks passed.\x1b[0m`,
    );
  } finally {
    if (server) await server.close();
  }
}

/** Fall back to `fallback` when the requested capability is not offered. */
function resolveChoice(
  kind: string,
  requested: string,
  available: string[],
  fallback: string,
): string {
  if (available.includes(requested)) return requested;
  info(
    `${kind} "${requested}" is not configured on this server; falling back to "${fallback}".`,
  );
  return fallback;
}

/** Poll a run to a terminal state, printing each status transition. */
async function pollRun(
  request: ReturnType<typeof makeClient>["request"],
  runId: string,
): Promise<Run> {
  let last = "";
  const deadline = Date.now() + 120_000;
  for (;;) {
    const res = await request<Run>("GET", `/runs/${runId}`, { ownerId: OWNER });
    const run = res.body;
    if (run.status !== last) {
      info(`status: ${last || "(start)"} → ${run.status}`);
      last = run.status;
    }
    // Artifact collection trails the terminal transition (it runs in the
    // executor's `finally`); `artifactsCollectedAt` marks the artifact list
    // as final, so on success wait for it before the artifacts assertions
    // below. On failure return immediately — the status check reports the
    // error, and a run that failed before provisioning never gets stamped.
    if (RUN_TERMINAL.has(run.status)) {
      if (run.status !== "succeeded" || run.artifactsCollectedAt !== null) {
        return run;
      }
    }
    if (Date.now() > deadline) {
      throw new Error(
        `run ${runId} did not finish (with artifacts collected) within 120s`,
      );
    }
    await sleep(500);
  }
}

/** Poll a deployment to a terminal state. */
async function pollDeployment(
  request: ReturnType<typeof makeClient>["request"],
  deploymentId: string,
): Promise<Deployment> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const res = await request<Deployment>(
      "GET",
      `/deployments/${deploymentId}`,
      {
        ownerId: OWNER,
      },
    );
    if (DEPLOY_TERMINAL.has(res.body.status)) return res.body;
    if (Date.now() > deadline) {
      throw new Error(`deployment ${deploymentId} did not finish within 60s`);
    }
    await sleep(500);
  }
}

main().catch((err: unknown) => {
  log(`\n\x1b[31m\x1b[1m✗ Demo failed:\x1b[0m ${String(err)}`);
  process.exitCode = 1;
});
