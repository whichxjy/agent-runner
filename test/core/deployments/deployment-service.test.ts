import { afterEach, describe, expect, test } from "vitest";
import { migratedDatabase, makeRun } from "../../storage/helpers.js";
import type { Handle } from "../../../src/storage/db.js";
import { insertRun } from "../../../src/storage/repositories/run-repository.js";
import { insertArtifacts } from "../../../src/storage/repositories/artifact-repository.js";
import { listAuditLogs } from "../../../src/core/audit/audit-service.js";
import {
  DeploymentNotFoundError,
  InvalidStateError,
  RunNotFoundError,
} from "../../../src/core/errors.js";
import {
  createDeployment,
  getDeployment,
  listDeployments,
} from "../../../src/core/deployments/deployment-service.js";

let handle: Handle | undefined;

afterEach(() => {
  handle?.close();
  handle = undefined;
});

function succeededRun(db: Handle["db"], ownerId = "owner-a") {
  return insertRun(db, makeRun({ ownerId, status: "succeeded" }));
}

let artifactSeq = 0;
function addArtifacts(db: Handle["db"], runId: string, paths: string[]) {
  insertArtifacts(
    db,
    paths.map((path) => ({
      id: `art_${(artifactSeq++).toString().padStart(4, "0")}`,
      runId,
      path,
      size: 1,
      contentType: "text/html",
      createdAt: new Date(),
    })),
  );
}

describe("deployment-service: create", () => {
  test("creates a pending deployment and audits in one transaction", () => {
    handle = migratedDatabase();
    const run = succeededRun(handle.db);
    let nudged: string | undefined;

    const dep = createDeployment(
      handle.db,
      { ownerId: "owner-a", runId: run.id, deployTarget: "local" },
      { onCreated: (d) => (nudged = d.id) },
    );

    expect(dep.status).toBe("pending");
    expect(dep.runId).toBe(run.id);
    expect(nudged).toBe(dep.id);
    const actions = listAuditLogs(handle.db, "owner-a", { limit: 10 }).map(
      (a) => a.action,
    );
    expect(actions).toContain("deployment.created");
  });

  test("rejects a run that is not succeeded with INVALID_STATE", () => {
    handle = migratedDatabase();
    const run = insertRun(handle.db, makeRun({ status: "running" }));
    expect(() =>
      createDeployment(handle!.db, {
        ownerId: "owner-a",
        runId: run.id,
        deployTarget: "local",
      }),
    ).toThrow(InvalidStateError);
  });

  test("rejects a cross-tenant run with RUN_NOT_FOUND", () => {
    handle = migratedDatabase();
    const run = succeededRun(handle.db, "owner-a");
    expect(() =>
      createDeployment(handle!.db, {
        ownerId: "owner-b",
        runId: run.id,
        deployTarget: "local",
      }),
    ).toThrow(RunNotFoundError);
  });

  test("allows multiple independent deployments per run", () => {
    handle = migratedDatabase();
    const run = succeededRun(handle.db);
    const a = createDeployment(handle.db, {
      ownerId: "owner-a",
      runId: run.id,
      deployTarget: "local",
    });
    const b = createDeployment(handle.db, {
      ownerId: "owner-a",
      runId: run.id,
      deployTarget: "local",
    });
    expect(a.id).not.toBe(b.id);
    expect(listDeployments(handle.db, "owner-a", run.id)).toHaveLength(2);
  });

  test("does not fire onCreated when validation fails", () => {
    handle = migratedDatabase();
    const run = insertRun(handle.db, makeRun({ status: "failed" }));
    let fired = false;
    expect(() =>
      createDeployment(
        handle!.db,
        { ownerId: "owner-a", runId: run.id, deployTarget: "local" },
        { onCreated: () => (fired = true) },
      ),
    ).toThrow(InvalidStateError);
    expect(fired).toBe(false);
  });
});

describe("deployment-service: default artifactPath resolution", () => {
  test("infers the single shared top-level dir as the publish root", () => {
    handle = migratedDatabase();
    const run = succeededRun(handle.db);
    addArtifacts(handle.db, run.id, ["output/index.html", "output/app.css"]);

    const dep = createDeployment(handle.db, {
      ownerId: "owner-a",
      runId: run.id,
      deployTarget: "local",
    });
    expect(dep.artifactPath).toBe("output");
  });

  test("falls back to run root when files span multiple top-level dirs", () => {
    handle = migratedDatabase();
    const run = succeededRun(handle.db);
    addArtifacts(handle.db, run.id, ["output/index.html", "logs/run.log"]);

    const dep = createDeployment(handle.db, {
      ownerId: "owner-a",
      runId: run.id,
      deployTarget: "local",
    });
    expect(dep.artifactPath).toBeNull();
  });

  test("falls back to run root when a file sits at the run root", () => {
    handle = migratedDatabase();
    const run = succeededRun(handle.db);
    addArtifacts(handle.db, run.id, ["index.html", "output/app.css"]);

    const dep = createDeployment(handle.db, {
      ownerId: "owner-a",
      runId: run.id,
      deployTarget: "local",
    });
    expect(dep.artifactPath).toBeNull();
  });

  test("an explicit artifactPath overrides the inference", () => {
    handle = migratedDatabase();
    const run = succeededRun(handle.db);
    addArtifacts(handle.db, run.id, ["output/index.html"]);

    const dep = createDeployment(handle.db, {
      ownerId: "owner-a",
      runId: run.id,
      deployTarget: "local",
      artifactPath: "output/nested",
    });
    expect(dep.artifactPath).toBe("output/nested");
  });

  test("no artifacts leaves artifactPath null (run root)", () => {
    handle = migratedDatabase();
    const run = succeededRun(handle.db);

    const dep = createDeployment(handle.db, {
      ownerId: "owner-a",
      runId: run.id,
      deployTarget: "local",
    });
    expect(dep.artifactPath).toBeNull();
  });
});

describe("deployment-service: get / list", () => {
  test("get is owner-scoped; cross-tenant throws DEPLOYMENT_NOT_FOUND", () => {
    handle = migratedDatabase();
    const run = succeededRun(handle.db);
    const dep = createDeployment(handle.db, {
      ownerId: "owner-a",
      runId: run.id,
      deployTarget: "local",
    });
    expect(getDeployment(handle.db, "owner-a", dep.id).id).toBe(dep.id);
    expect(() => getDeployment(handle!.db, "owner-b", dep.id)).toThrow(
      DeploymentNotFoundError,
    );
  });
});
