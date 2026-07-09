import { afterEach, describe, expect, test } from "vitest";
import { migratedDatabase, makeRun } from "./helpers.js";
import type { Handle } from "../../src/storage/db.js";
import {
  getRunByIdempotencyKey,
  getRunForOwner,
  insertRun,
  listRunsForOwner,
  updateRunStatus,
} from "../../src/storage/repositories/run-repository.js";

let handle: Handle | undefined;

afterEach(() => {
  handle?.close();
  handle = undefined;
});

describe("run-repository", () => {
  test("cross-tenant read returns undefined", () => {
    handle = migratedDatabase();
    const run = insertRun(handle.db, makeRun({ ownerId: "owner-a" }));
    expect(getRunForOwner(handle.db, "owner-a", run.id)).toBeDefined();
    expect(getRunForOwner(handle.db, "owner-b", run.id)).toBeUndefined();
  });

  test("lists an owner's runs newest first", () => {
    handle = migratedDatabase();
    const older = insertRun(
      handle.db,
      makeRun({ createdAt: new Date("2026-07-01T00:00:00Z") }),
    );
    const newer = insertRun(
      handle.db,
      makeRun({ createdAt: new Date("2026-07-05T00:00:00Z") }),
    );
    const list = listRunsForOwner(handle.db, "owner-a", { limit: 10 });
    expect(list.map((r) => r.id)).toEqual([newer.id, older.id]);
  });

  test("partial unique index enforces idempotency key per owner", () => {
    handle = migratedDatabase();
    insertRun(handle.db, makeRun({ idempotencyKey: "key-1" }));
    expect(() =>
      insertRun(handle!.db, makeRun({ idempotencyKey: "key-1" })),
    ).toThrow(/UNIQUE/i);
    // Different owner with the same key is allowed.
    expect(() =>
      insertRun(
        handle!.db,
        makeRun({ ownerId: "owner-b", idempotencyKey: "key-1" }),
      ),
    ).not.toThrow();
  });

  test("keyless runs are exempt from the unique index", () => {
    handle = migratedDatabase();
    insertRun(handle.db, makeRun({ idempotencyKey: null }));
    expect(() =>
      insertRun(handle!.db, makeRun({ idempotencyKey: null })),
    ).not.toThrow();
  });

  test("finds a run by its idempotency key", () => {
    handle = migratedDatabase();
    const run = insertRun(handle.db, makeRun({ idempotencyKey: "key-x" }));
    expect(getRunByIdempotencyKey(handle.db, "owner-a", "key-x")?.id).toBe(
      run.id,
    );
  });

  test("compare-and-set transitions only from the expected state", () => {
    handle = migratedDatabase();
    const run = insertRun(handle.db, makeRun({ status: "queued" }));

    const started = new Date();
    const moved = updateRunStatus(handle.db, run.id, "queued", "provisioning", {
      startedAt: started,
      deadlineAt: new Date(started.getTime() + 3600_000),
    });
    expect(moved?.status).toBe("provisioning");
    expect(moved?.startedAt).toEqual(started);

    // A second attempt from the now-stale `queued` state is a no-op.
    const lost = updateRunStatus(handle.db, run.id, "queued", "running");
    expect(lost).toBeUndefined();
    expect(getRunForOwner(handle.db, "owner-a", run.id)?.status).toBe(
      "provisioning",
    );
  });
});
