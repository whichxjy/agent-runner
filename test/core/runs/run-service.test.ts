import { afterEach, describe, expect, test } from "vitest";
import { migratedDatabase } from "../../storage/helpers.js";
import type { Handle } from "../../../src/storage/db.js";
import { getRunById } from "../../../src/storage/repositories/run-repository.js";
import { updateRunStatus } from "../../../src/storage/repositories/run-repository.js";
import { listAuditLogs } from "../../../src/core/audit/audit-service.js";
import {
  IdempotencyKeyConflictError,
  InvalidStateError,
  RunNotFoundError,
} from "../../../src/core/errors.js";
import {
  cancelRun,
  createRun,
  getRun,
  listRuns,
} from "../../../src/core/runs/run-service.js";
import type { CreateRunInput } from "../../../src/core/runs/run-service.js";

let handle: Handle | undefined;

afterEach(() => {
  handle?.close();
  handle = undefined;
});

function input(overrides: Partial<CreateRunInput> = {}): CreateRunInput {
  return {
    ownerId: "owner-a",
    sourceRepoUrl: "https://example.com/repo.git",
    agentType: "stub",
    prompt: "build it",
    provider: "local",
    timeoutSeconds: 3600,
    ...overrides,
  };
}

describe("run-service: create", () => {
  test("persists a queued run and audits run.created in one transaction", () => {
    handle = migratedDatabase();
    const { run, replayed } = createRun(handle.db, input());

    expect(replayed).toBe(false);
    expect(run.status).toBe("queued");
    expect(getRunById(handle.db, run.id)?.status).toBe("queued");
    const audits = listAuditLogs(handle.db, "owner-a", { limit: 10 });
    expect(audits.map((a) => a.action)).toEqual(["run.created"]);
    expect(audits[0].targetId).toBe(run.id);
  });

  test("fires onCreated for a new run", () => {
    handle = migratedDatabase();
    let nudged: string | undefined;
    const { run } = createRun(handle.db, input(), {
      onCreated: (r) => (nudged = r.id),
    });
    expect(nudged).toBe(run.id);
  });

  test("same key + same payload returns the existing run (replay)", () => {
    handle = migratedDatabase();
    const first = createRun(handle.db, input({ idempotencyKey: "key-1" }));
    let nudged = false;
    const second = createRun(handle.db, input({ idempotencyKey: "key-1" }), {
      onCreated: () => (nudged = true),
    });

    expect(second.replayed).toBe(true);
    expect(second.run.id).toBe(first.run.id);
    expect(nudged).toBe(false);
    // Only one run and one audit entry exist.
    expect(listRuns(handle.db, "owner-a", { limit: 10 }).items).toHaveLength(1);
    expect(listAuditLogs(handle.db, "owner-a", { limit: 10 })).toHaveLength(1);
  });

  test("same key + different payload throws IDEMPOTENCY_KEY_CONFLICT", () => {
    handle = migratedDatabase();
    createRun(handle.db, input({ idempotencyKey: "key-1", prompt: "one" }));
    expect(() =>
      createRun(handle!.db, input({ idempotencyKey: "key-1", prompt: "two" })),
    ).toThrow(IdempotencyKeyConflictError);
  });

  test("payload hash is order-insensitive for env and secretRefs", () => {
    handle = migratedDatabase();
    const a = createRun(
      handle.db,
      input({
        idempotencyKey: "key-1",
        env: { A: "1", B: "2" },
        secretRefs: ["X", "Y"],
      }),
    );
    const b = createRun(
      handle.db,
      input({
        idempotencyKey: "key-1",
        env: { B: "2", A: "1" },
        secretRefs: ["Y", "X"],
      }),
    );
    expect(b.replayed).toBe(true);
    expect(b.run.id).toBe(a.run.id);
  });

  test("same key for different owners creates independent runs", () => {
    handle = migratedDatabase();
    const a = createRun(handle.db, input({ idempotencyKey: "shared" }));
    const b = createRun(
      handle.db,
      input({ ownerId: "owner-b", idempotencyKey: "shared" }),
    );
    expect(b.replayed).toBe(false);
    expect(b.run.id).not.toBe(a.run.id);
  });
});

describe("run-service: get / list", () => {
  test("get is owner-scoped; cross-tenant throws RUN_NOT_FOUND", () => {
    handle = migratedDatabase();
    const { run } = createRun(handle.db, input());
    expect(getRun(handle.db, "owner-a", run.id).id).toBe(run.id);
    expect(() => getRun(handle!.db, "owner-b", run.id)).toThrow(
      RunNotFoundError,
    );
  });

  test("list returns an owner's runs with pagination echo", () => {
    handle = migratedDatabase();
    createRun(handle.db, input());
    createRun(handle.db, input());
    const result = listRuns(handle.db, "owner-a", { limit: 20 });
    expect(result.items).toHaveLength(2);
    expect(result).toMatchObject({ limit: 20, offset: 0 });
  });
});

describe("run-service: cancel", () => {
  test("cancels a queued run, audits, and fires onCancelled", () => {
    handle = migratedDatabase();
    const { run } = createRun(handle.db, input());
    let stopped: string | undefined;
    const cancelled = cancelRun(handle.db, "owner-a", run.id, {
      onCancelled: (r) => (stopped = r.id),
    });

    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.finishedAt).toBeInstanceOf(Date);
    expect(stopped).toBe(run.id);
    const actions = listAuditLogs(handle.db, "owner-a", { limit: 10 }).map(
      (a) => a.action,
    );
    expect(actions).toContain("run.cancelled");
  });

  test("cancelling a terminal run throws INVALID_STATE", () => {
    handle = migratedDatabase();
    const { run } = createRun(handle.db, input());
    // Drive to a terminal state directly.
    updateRunStatus(handle.db, run.id, "queued", "provisioning");
    updateRunStatus(handle.db, run.id, "provisioning", "running");
    updateRunStatus(handle.db, run.id, "running", "succeeded", {
      finishedAt: new Date(),
    });

    expect(() => cancelRun(handle!.db, "owner-a", run.id)).toThrow(
      InvalidStateError,
    );
  });

  test("cancelling a cross-tenant run throws RUN_NOT_FOUND", () => {
    handle = migratedDatabase();
    const { run } = createRun(handle.db, input());
    expect(() => cancelRun(handle!.db, "owner-b", run.id)).toThrow(
      RunNotFoundError,
    );
  });

  test("does not fire onCancelled when the cancel fails", () => {
    handle = migratedDatabase();
    const { run } = createRun(handle.db, input());
    updateRunStatus(handle.db, run.id, "queued", "cancelled", {
      finishedAt: new Date(),
    });
    let fired = false;
    expect(() =>
      cancelRun(handle!.db, "owner-a", run.id, {
        onCancelled: () => (fired = true),
      }),
    ).toThrow(InvalidStateError);
    expect(fired).toBe(false);
  });
});
