import { afterEach, describe, expect, test } from "vitest";
import { migratedDatabase, makeRun } from "../../storage/helpers.js";
import type { Handle } from "../../../src/storage/db.js";
import { insertRun } from "../../../src/storage/repositories/run-repository.js";
import { listAuditLogs } from "../../../src/core/audit/audit-service.js";
import { createDeployment } from "../../../src/core/deployments/deployment-service.js";
import { executeDeployment } from "../../../src/core/deployments/deploy-executor.js";
import { getDeploymentForOwner } from "../../../src/storage/repositories/deployment-repository.js";
import { DeployRegistry } from "../../../src/adapters/deploy/registry.js";
import type { DeployAdapter } from "../../../src/adapters/deploy/adapter.js";
import type { ArtifactStore } from "../../../src/storage/artifact-store.js";

let handle: Handle | undefined;

afterEach(() => {
  handle?.close();
  handle = undefined;
});

/** The executor only calls `runDir`, so a minimal stub suffices. */
const artifactStore = {
  runDir: () => "/tmp/deploy-executor-test",
} as unknown as ArtifactStore;

function registryWith(adapter: DeployAdapter): DeployRegistry {
  const registry = new DeployRegistry();
  registry.register(adapter);
  return registry;
}

function pendingDeployment(db: Handle["db"], deployTarget: string) {
  const run = insertRun(db, makeRun({ status: "succeeded" }));
  return createDeployment(db, {
    ownerId: "owner-a",
    runId: run.id,
    deployTarget,
  });
}

describe("deploy-executor: logs and terminal audit", () => {
  test("persists adapter log lines and audits deployment.finished on success", async () => {
    handle = migratedDatabase();
    const adapter: DeployAdapter = {
      name: "fake",
      deploy: (input) => {
        input.onLog?.("uploading 2 files");
        input.onLog?.("published");
        return Promise.resolve({ url: "https://example.test/site" });
      },
    };
    const dep = pendingDeployment(handle.db, "fake");

    await executeDeployment(
      { db: handle.db, deployRegistry: registryWith(adapter), artifactStore },
      dep,
    );

    const final = getDeploymentForOwner(handle.db, "owner-a", dep.id);
    expect(final?.status).toBe("succeeded");
    expect(final?.logsJson).toEqual(["uploading 2 files", "published"]);
    const finished = listAuditLogs(handle.db, "owner-a", { limit: 10 }).find(
      (a) => a.action === "deployment.finished",
    );
    expect(finished?.outcome).toBe("success");
    expect(finished?.targetId).toBe(dep.id);
  });

  test("keeps logs and audits a failure outcome when the adapter throws", async () => {
    handle = migratedDatabase();
    const adapter: DeployAdapter = {
      name: "fake",
      deploy: (input) => {
        input.onLog?.("uploading 2 files");
        return Promise.reject(new Error("upstream exploded"));
      },
    };
    const dep = pendingDeployment(handle.db, "fake");

    await executeDeployment(
      { db: handle.db, deployRegistry: registryWith(adapter), artifactStore },
      dep,
    );

    const final = getDeploymentForOwner(handle.db, "owner-a", dep.id);
    expect(final?.status).toBe("failed");
    expect(final?.errorCode).toBe("DEPLOY_ERROR");
    expect(final?.logsJson).toEqual(["uploading 2 files"]);
    const finished = listAuditLogs(handle.db, "owner-a", { limit: 10 }).find(
      (a) => a.action === "deployment.finished",
    );
    expect(finished?.outcome).toBe("failure");
    expect(finished?.detailJson).toMatchObject({ errorCode: "DEPLOY_ERROR" });
  });

  test("audits a failure when the target is not configured", async () => {
    handle = migratedDatabase();
    const dep = pendingDeployment(handle.db, "missing-target");

    await executeDeployment(
      { db: handle.db, deployRegistry: new DeployRegistry(), artifactStore },
      dep,
    );

    const final = getDeploymentForOwner(handle.db, "owner-a", dep.id);
    expect(final?.status).toBe("failed");
    expect(final?.errorCode).toBe("DEPLOY_NOT_CONFIGURED");
    const finished = listAuditLogs(handle.db, "owner-a", { limit: 10 }).find(
      (a) => a.action === "deployment.finished",
    );
    expect(finished?.outcome).toBe("failure");
  });
});
