import { afterEach, describe, expect, test } from "vitest";
import { migratedDatabase, makeRun } from "../../storage/helpers.js";
import type { Handle } from "../../../src/storage/db.js";
import { insertRun } from "../../../src/storage/repositories/run-repository.js";
import { updateRunStatus } from "../../../src/storage/repositories/run-repository.js";
import { getRunById } from "../../../src/storage/repositories/run-repository.js";
import {
  listAuditLogs,
  recordAudit,
} from "../../../src/core/audit/audit-service.js";

let handle: Handle | undefined;

afterEach(() => {
  handle?.close();
  handle = undefined;
});

describe("audit-service", () => {
  test("records an entry and lists it back for the owner", () => {
    handle = migratedDatabase();
    const entry = recordAudit(handle.db, {
      ownerId: "owner-a",
      actor: "owner-a",
      action: "run.created",
      targetType: "run",
      targetId: "run_1",
      outcome: "success",
    });

    expect(entry.action).toBe("run.created");
    const logs = listAuditLogs(handle.db, "owner-a", { limit: 10 });
    expect(logs).toHaveLength(1);
    expect(logs[0].id).toBe(entry.id);
  });

  test("stores failure outcome with a structured error detail", () => {
    handle = migratedDatabase();
    recordAudit(handle.db, {
      ownerId: "owner-a",
      actor: "owner-a",
      action: "runtime.destroyed",
      targetType: "run",
      targetId: "run_1",
      outcome: "failure",
      detail: { errorCode: "PROVIDER_UNREACHABLE" },
    });

    const [log] = listAuditLogs(handle.db, "owner-a", { limit: 10 });
    expect(log.outcome).toBe("failure");
    expect(log.detailJson).toEqual({ errorCode: "PROVIDER_UNREACHABLE" });
  });

  test("listing is owner-scoped", () => {
    handle = migratedDatabase();
    recordAudit(handle.db, {
      ownerId: "owner-a",
      actor: "owner-a",
      action: "run.created",
      targetType: "run",
      targetId: "run_a",
      outcome: "success",
    });
    recordAudit(handle.db, {
      ownerId: "owner-b",
      actor: "owner-b",
      action: "run.created",
      targetType: "run",
      targetId: "run_b",
      outcome: "success",
    });

    expect(listAuditLogs(handle.db, "owner-a", { limit: 10 })).toHaveLength(1);
    expect(listAuditLogs(handle.db, "owner-b", { limit: 10 })).toHaveLength(1);
  });

  test("composes inside a transaction with the recorded state change", () => {
    handle = migratedDatabase();
    const run = insertRun(handle.db, makeRun({ status: "running" }));

    // A transition + its audit entry commit together.
    handle.db.transaction((tx) => {
      updateRunStatus(tx, run.id, "running", "cancelled", {
        finishedAt: new Date(),
      });
      recordAudit(tx, {
        ownerId: run.ownerId,
        actor: run.ownerId,
        action: "run.cancelled",
        targetType: "run",
        targetId: run.id,
        outcome: "success",
      });
    });

    expect(getRunById(handle.db, run.id)?.status).toBe("cancelled");
    const logs = listAuditLogs(handle.db, run.ownerId, { limit: 10 });
    expect(logs.map((l) => l.action)).toContain("run.cancelled");
  });

  test("a throw inside the transaction rolls back both the change and the audit", () => {
    handle = migratedDatabase();
    const run = insertRun(handle.db, makeRun({ status: "running" }));

    expect(() =>
      handle!.db.transaction((tx) => {
        updateRunStatus(tx, run.id, "running", "cancelled");
        recordAudit(tx, {
          ownerId: run.ownerId,
          actor: run.ownerId,
          action: "run.cancelled",
          targetType: "run",
          targetId: run.id,
          outcome: "success",
        });
        throw new Error("boom");
      }),
    ).toThrow("boom");

    // Rolled back: status unchanged and no audit entry persisted.
    expect(getRunById(handle.db, run.id)?.status).toBe("running");
    expect(listAuditLogs(handle.db, run.ownerId, { limit: 10 })).toHaveLength(
      0,
    );
  });
});
