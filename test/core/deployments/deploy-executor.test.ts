import { afterEach, describe, expect, test } from "vitest";
import { migratedDatabase, makeRun } from "../../storage/helpers.js";
import type { Handle } from "../../../src/storage/db.js";
import { insertRun } from "../../../src/storage/repositories/run-repository.js";
import { listAuditLogs } from "../../../src/core/audit/audit-service.js";
import { createDeployment } from "../../../src/core/deployments/deployment-service.js";
import { executeDeployment } from "../../../src/core/deployments/deploy-executor.js";
import { getDeploymentForOwner } from "../../../src/storage/repositories/deployment-repository.js";
import { DeployRegistry } from "../../../src/adapters/deploy/registry.js";
import { createRedactor } from "../../../src/core/secrets/redactor.js";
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

function pendingDeployment(
  db: Handle["db"],
  deployTarget: string,
  artifactPath?: string,
) {
  const run = insertRun(db, makeRun({ status: "succeeded" }));
  return createDeployment(db, {
    ownerId: "owner-a",
    runId: run.id,
    deployTarget,
    artifactPath,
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

  test("redacts registered credentials from persisted deploy logs", async () => {
    handle = migratedDatabase();
    const adapter: DeployAdapter = {
      name: "fake",
      deploy: (input) => {
        // A CLI echoing its own credential must not land in the database.
        input.onLog?.("authenticating with token cf-token-123456");
        return Promise.resolve({ url: "https://example.test/site" });
      },
    };
    const redactor = createRedactor();
    redactor.register("cf-token-123456");
    const dep = pendingDeployment(handle.db, "fake");

    await executeDeployment(
      {
        db: handle.db,
        deployRegistry: registryWith(adapter),
        artifactStore,
        redactor,
      },
      dep,
    );

    const final = getDeploymentForOwner(handle.db, "owner-a", dep.id);
    expect(final?.status).toBe("succeeded");
    expect(final?.logsJson.join("\n")).not.toContain("cf-token-123456");
    expect(final?.logsJson).toEqual(["authenticating with token [REDACTED]"]);
  });

  test("fails without invoking the adapter when artifactPath escapes the run directory", async () => {
    handle = migratedDatabase();
    let adapterCalled = false;
    const adapter: DeployAdapter = {
      name: "fake",
      deploy: () => {
        adapterCalled = true;
        return Promise.resolve({ url: "https://example.test/site" });
      },
    };
    // The API schema rejects traversal lexically; this exercises the
    // executor's defence-in-depth check for non-HTTP callers.
    const dep = pendingDeployment(handle.db, "fake", "../victim-run");

    await executeDeployment(
      { db: handle.db, deployRegistry: registryWith(adapter), artifactStore },
      dep,
    );

    expect(adapterCalled).toBe(false);
    const final = getDeploymentForOwner(handle.db, "owner-a", dep.id);
    expect(final?.status).toBe("failed");
    expect(final?.errorCode).toBe("DEPLOY_ERROR");
    expect(final?.errorMessage).toContain("escapes");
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
