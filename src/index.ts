import { buildApp } from "./api/app.js";
import { buildAgentTemplates } from "./config/agent-templates.js";
import { loadConfig } from "./config/env.js";
import { buildDeployRegistry } from "./adapters/deploy/registry.js";
import { buildProviderRegistry } from "./adapters/runtime/registry.js";
import { readStubAgentSource } from "./adapters/runtime/stub-agent-source.js";
import { executeDeployment } from "./core/deployments/deploy-executor.js";
import { Worker, recoverInFlightRuns } from "./core/runs/worker.js";
import { createRedactor } from "./core/secrets/redactor.js";
import { createDatabase } from "./storage/db.js";
import { createArtifactStore } from "./storage/artifact-store.js";
import { applyMigrations } from "./storage/migrate.js";
import type { ExecutorDeps } from "./core/runs/executor.js";

/**
 * Composition root (docs/design/architecture.md §6). Boot order matters:
 * migrate → crash-recovery sweep (before any new work) → start the worker →
 * build the HTTP app → listen. The API layer (Phase 5) is a thin adapter over
 * the same services the worker uses; it is handed the shared registries, the
 * artifact store, and callbacks that nudge the worker / kick off async deploys.
 */
async function main(): Promise<void> {
  const config = loadConfig();

  const database = createDatabase(config.storage.dataDir);
  applyMigrations(database.db);

  const providers = buildProviderRegistry(config);
  const deployRegistry = buildDeployRegistry(config);
  const artifactStore = createArtifactStore(config.storage.dataDir);

  const templates = buildAgentTemplates(config.agents.templateOverrides);

  // Deploy adapters shell out to external CLIs/APIs that may echo their own
  // credentials; redact the configured ones from persisted deploy logs.
  const deployLogRedactor = createRedactor(config.redaction.minLength);
  for (const credential of [
    config.daytona.apiKey,
    config.cloudflarePages.apiToken,
  ]) {
    if (credential) deployLogRedactor.register(credential);
  }

  const executorDeps: ExecutorDeps = {
    db: database.db,
    artifactStore,
    templates,
    stubAgentSource: await readStubAgentSource(),
    redactionMinLength: config.redaction.minLength,
  };

  // Fail any run left in-flight by a previous process, and destroy its runtime,
  // before the worker starts picking up new work.
  await recoverInFlightRuns(database.db, providers);

  const worker = new Worker(database.db, providers, executorDeps);
  worker.start();

  const app = buildApp({
    db: database.db,
    config,
    providers,
    deployRegistry,
    artifactStore,
    templates,
    // Minimise queue latency: wake the poll loop the moment a run is created.
    onRunCreated: () => worker.nudge(),
    // Interrupt an in-flight run once the cancel CAS has won.
    onRunCancelled: (run) => worker.cancel(run.id),
    // Publish out-of-band so POST /deployments can return 201 immediately.
    onDeploymentCreated: (deployment) => {
      void executeDeployment(
        {
          db: database.db,
          deployRegistry,
          artifactStore,
          redactor: deployLogRedactor,
        },
        deployment,
      );
    },
  });

  const shutdown = async (): Promise<void> => {
    await worker.stop();
    await app.close();
    database.close();
  };

  try {
    await app.listen({ port: config.server.port, host: config.server.host });
  } catch (err) {
    app.log.error(err);
    await shutdown();
    process.exit(1);
  }
}

void main();
