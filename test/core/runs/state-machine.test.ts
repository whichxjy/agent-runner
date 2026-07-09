import { afterEach, describe, expect, test } from "vitest";
import { migratedDatabase, makeRun } from "../../storage/helpers.js";
import type { Handle } from "../../../src/storage/db.js";
import {
  getRunById,
  insertRun,
} from "../../../src/storage/repositories/run-repository.js";
import {
  ALLOWED_TRANSITIONS,
  InvalidStateError,
  TERMINAL_STATUSES,
  canTransition,
  isTerminal,
  transition,
} from "../../../src/core/runs/state-machine.js";
import { RUN_STATUSES } from "../../../src/storage/schema.js";

let handle: Handle | undefined;

afterEach(() => {
  handle?.close();
  handle = undefined;
});

describe("state-machine: pure transition rules", () => {
  test("terminal states allow no outgoing transitions", () => {
    for (const status of TERMINAL_STATUSES) {
      expect(isTerminal(status)).toBe(true);
      expect(ALLOWED_TRANSITIONS[status]).toEqual([]);
    }
  });

  test("non-terminal states are not terminal", () => {
    for (const status of ["queued", "provisioning", "running"] as const) {
      expect(isTerminal(status)).toBe(false);
    }
  });

  test("matches the documented allowed-transition table", () => {
    expect(canTransition("queued", "provisioning")).toBe(true);
    expect(canTransition("queued", "cancelled")).toBe(true);
    // Crash recovery (§6) and an unregistered provider fail a queued run
    // directly, without routing it through provisioning.
    expect(canTransition("queued", "failed")).toBe(true);
    expect(canTransition("provisioning", "running")).toBe(true);
    expect(canTransition("provisioning", "failed")).toBe(true);
    expect(canTransition("provisioning", "cancelled")).toBe(true);
    expect(canTransition("provisioning", "timed_out")).toBe(true);
    expect(canTransition("running", "succeeded")).toBe(true);
    expect(canTransition("running", "failed")).toBe(true);
    expect(canTransition("running", "cancelled")).toBe(true);
    expect(canTransition("running", "timed_out")).toBe(true);
  });

  test("rejects illegal pairs", () => {
    expect(canTransition("queued", "running")).toBe(false);
    expect(canTransition("queued", "succeeded")).toBe(false);
    expect(canTransition("provisioning", "succeeded")).toBe(false);
    expect(canTransition("running", "provisioning")).toBe(false);
    // No transition may leave a terminal state.
    for (const from of TERMINAL_STATUSES) {
      for (const to of RUN_STATUSES) {
        expect(canTransition(from, to)).toBe(false);
      }
    }
  });
});

describe("state-machine: transition() against the DB", () => {
  test("legal transition performs the CAS and returns the updated run", () => {
    handle = migratedDatabase();
    const run = insertRun(handle.db, makeRun({ status: "queued" }));

    const started = new Date();
    const moved = transition(handle.db, run.id, "queued", "provisioning", {
      startedAt: started,
      deadlineAt: new Date(started.getTime() + 3600_000),
    });

    expect(moved?.status).toBe("provisioning");
    expect(moved?.startedAt).toEqual(started);
    expect(getRunById(handle.db, run.id)?.status).toBe("provisioning");
  });

  test("illegal transition throws INVALID_STATE and does not touch the row", () => {
    handle = migratedDatabase();
    const run = insertRun(handle.db, makeRun({ status: "queued" }));

    expect(() => transition(handle!.db, run.id, "queued", "succeeded")).toThrow(
      InvalidStateError,
    );
    try {
      transition(handle.db, run.id, "queued", "succeeded");
    } catch (err) {
      expect((err as InvalidStateError).code).toBe("INVALID_STATE");
    }
    expect(getRunById(handle.db, run.id)?.status).toBe("queued");
  });

  test("a lost CAS race is a no-op returning undefined", () => {
    handle = migratedDatabase();
    const run = insertRun(handle.db, makeRun({ status: "queued" }));

    // First legal transition wins.
    expect(
      transition(handle.db, run.id, "queued", "provisioning")?.status,
    ).toBe("provisioning");
    // A second attempt from the now-stale `queued` state matches no row.
    expect(
      transition(handle.db, run.id, "queued", "cancelled"),
    ).toBeUndefined();
    expect(getRunById(handle.db, run.id)?.status).toBe("provisioning");
  });

  test("competing terminal transitions yield exactly one winner", () => {
    handle = migratedDatabase();
    const run = insertRun(handle.db, makeRun({ status: "running" }));

    // cancel vs. timeout vs. completion all race on the same CAS from `running`.
    const cancelWon = transition(handle.db, run.id, "running", "cancelled");
    const timeoutWon = transition(handle.db, run.id, "running", "timed_out");
    const succeedWon = transition(handle.db, run.id, "running", "succeeded");

    const winners = [cancelWon, timeoutWon, succeedWon].filter(Boolean);
    expect(winners).toHaveLength(1);
    expect(cancelWon?.status).toBe("cancelled");
    expect(isTerminal(getRunById(handle.db, run.id)!.status)).toBe(true);
  });
});
