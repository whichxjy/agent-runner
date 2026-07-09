import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migratedDatabase } from "../storage/helpers.js";
import {
  FakeProvider,
  type FakeProviderOptions,
} from "../core/runs/fake-provider.js";
import { buildApp } from "../../src/api/app.js";
import { buildAgentTemplates } from "../../src/config/agent-templates.js";
import { loadConfig } from "../../src/config/env.js";
import { buildDeployRegistry } from "../../src/adapters/deploy/registry.js";
import { ProviderRegistry } from "../../src/adapters/runtime/registry.js";
import { executeDeployment } from "../../src/core/deployments/deploy-executor.js";
import { Worker } from "../../src/core/runs/worker.js";
import { createArtifactStore } from "../../src/storage/artifact-store.js";
import type { FastifyInstance, InjectOptions } from "fastify";
import type { ExecutorDeps } from "../../src/core/runs/executor.js";
import type { Db } from "../../src/storage/db.js";

/**
 * Full-stack API test harness: the same wiring as the composition root
 * (`src/index.ts`) — HTTP app + worker + async deploy task — but on an
 * in-memory database, a temp artifact dir, and the in-memory `FakeProvider`
 * (registered as provider `"fake"`). This is what the §8 requirement "the
 * provider adapter can be swapped or mocked" looks like in practice: the whole
 * stack runs against the mock with no code changes.
 */
export interface ApiHarness {
  app: FastifyInstance;
  db: Db;
  provider: FakeProvider;
  worker: Worker;
  close(): Promise<void>;
}

export interface HarnessOptions {
  /** Scripted exec behaviour for the FakeProvider (defaults to instant exit 0). */
  onExec?: FakeProviderOptions["onExec"];
  /** Environment the executor resolves `secretRefs` from (defaults to empty). */
  secretsEnv?: NodeJS.ProcessEnv;
}

export async function createApiHarness(
  options: HarnessOptions = {},
): Promise<ApiHarness> {
  const handle = migratedDatabase();
  const dataDir = await mkdtemp(join(tmpdir(), "api-test-"));
  const config = loadConfig({ NODE_ENV: "test", DATA_DIR: dataDir });

  const provider = new FakeProvider({ onExec: options.onExec });
  const providers = new ProviderRegistry();
  providers.register(provider);
  const deployRegistry = buildDeployRegistry(config);
  const artifactStore = createArtifactStore(dataDir);

  const templates = buildAgentTemplates();

  const executorDeps: ExecutorDeps = {
    db: handle.db,
    artifactStore,
    templates,
    stubAgentSource: "// stub",
    redactionMinLength: config.redaction.minLength,
    secretsEnv: options.secretsEnv ?? {},
  };

  const worker = new Worker(handle.db, providers, executorDeps, {
    pollIntervalMs: 10,
  });
  worker.start();

  const app = buildApp(
    {
      db: handle.db,
      config,
      providers,
      deployRegistry,
      artifactStore,
      templates,
      onRunCreated: () => worker.nudge(),
      onRunCancelled: (run) => worker.cancel(run.id),
      onDeploymentCreated: (deployment) => {
        void executeDeployment(
          { db: handle.db, deployRegistry, artifactStore },
          deployment,
        );
      },
    },
    { logger: false },
  );
  await app.ready();

  return {
    app,
    db: handle.db,
    provider,
    worker,
    async close() {
      await worker.stop();
      await app.close();
      handle.close();
    },
  };
}

/** Inject a request as `ownerId` (sets the `X-Owner-Id` tenancy header). */
export function injectAs(
  app: FastifyInstance,
  ownerId: string,
  opts: InjectOptions,
) {
  return app.inject({
    ...opts,
    headers: { "x-owner-id": ownerId, ...(opts.headers ?? {}) },
  });
}

/** A minimal valid `POST /runs` body against the `fake` provider. */
export function runBody(overrides: Record<string, unknown> = {}) {
  return {
    source: { repoUrl: "https://example.com/repo.git" },
    agentType: "stub",
    prompt: "build the demo site",
    provider: "fake",
    ...overrides,
  };
}

/** Poll until `predicate` holds or fail after `timeoutMs`. */
export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Poll `GET /runs/:id` until its status matches, or fail after `timeoutMs`. */
export async function waitForRunStatus(
  app: FastifyInstance,
  ownerId: string,
  runId: string,
  statuses: string | string[],
  timeoutMs = 3000,
): Promise<Record<string, unknown>> {
  const wanted = Array.isArray(statuses) ? statuses : [statuses];
  const start = Date.now();
  for (;;) {
    const res = await injectAs(app, ownerId, {
      method: "GET",
      url: `/runs/${runId}`,
    });
    const run = res.json<Record<string, unknown>>();
    const status = typeof run.status === "string" ? run.status : undefined;
    if (res.statusCode === 200 && status && wanted.includes(status)) {
      return run;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(
        `run ${runId} did not reach ${wanted.join("|")} within ${timeoutMs}ms (last: ${String(status)})`,
      );
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}
