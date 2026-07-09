import type { AgentTemplateRegistry } from "../config/agent-templates.js";
import type { Config } from "../config/env.js";
import type { DeployRegistry } from "../adapters/deploy/registry.js";
import type { ProviderRegistry } from "../adapters/runtime/registry.js";
import type { ArtifactStore } from "../storage/artifact-store.js";
import type { Db } from "../storage/db.js";
import type { Deployment, Run } from "../storage/schema.js";

/**
 * Dependencies the API layer needs, assembled in the composition root
 * (`src/index.ts`) and threaded into `buildApp`. Keeping this a plain bag of
 * ports (no framework types) means routes stay thin adapters over the existing
 * services and the app is trivial to construct in tests.
 */
export interface ApiDeps {
  db: Db;
  config: Config;
  providers: ProviderRegistry;
  deployRegistry: DeployRegistry;
  artifactStore: ArtifactStore;
  /** Agent template registry, exposed read-only via `GET /meta`. */
  templates: AgentTemplateRegistry;
  /** Wake the worker immediately after a run is created (minimise queue latency). */
  onRunCreated?: (run: Run) => void;
  /** Interrupt an in-flight run's execution after a cancel wins its CAS. */
  onRunCancelled?: (run: Run) => void;
  /** Kick off the async publish after a deployment's `pending` record commits. */
  onDeploymentCreated?: (deployment: Deployment) => void;
}

/**
 * Per-request tenant identity, decorated by the tenancy hook. Declared on the
 * Fastify request via module augmentation in `tenancy.ts`.
 */
export interface RequestTenant {
  ownerId: string;
}
