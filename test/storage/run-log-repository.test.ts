import { afterEach, describe, expect, test } from "vitest";
import { migratedDatabase, makeRun } from "./helpers.js";
import type { Handle } from "../../src/storage/db.js";
import { insertRun } from "../../src/storage/repositories/run-repository.js";
import {
  appendLog,
  maxSeq,
  queryLogs,
  totalLogBytes,
} from "../../src/storage/repositories/run-log-repository.js";

let handle: Handle | undefined;

afterEach(() => {
  handle?.close();
  handle = undefined;
});

function seedLog(runId: string, seq: number, content: string) {
  appendLog(handle!.db, {
    runId,
    seq,
    timestamp: new Date(),
    stream: "stdout",
    content,
  });
}

describe("run-log-repository", () => {
  test("queries logs after a cursor in seq order", () => {
    handle = migratedDatabase();
    const run = insertRun(handle.db, makeRun());
    seedLog(run.id, 0, "a");
    seedLog(run.id, 1, "b");
    seedLog(run.id, 2, "c");

    const all = queryLogs(handle.db, run.id, { limit: 10 });
    expect(all.map((l) => l.content)).toEqual(["a", "b", "c"]);

    const after = queryLogs(handle.db, run.id, { after: 0, limit: 10 });
    expect(after.map((l) => l.seq)).toEqual([1, 2]);
  });

  test("maxSeq and totalLogBytes are scoped per run", () => {
    handle = migratedDatabase();
    const runA = insertRun(handle.db, makeRun());
    const runB = insertRun(handle.db, makeRun());
    seedLog(runA.id, 0, "hello");
    seedLog(runA.id, 1, "world");
    seedLog(runB.id, 0, "x");

    expect(maxSeq(handle.db, runA.id)).toBe(1);
    expect(maxSeq(handle.db, runB.id)).toBe(0);
    expect(totalLogBytes(handle.db, runA.id)).toBe(10);
    expect(totalLogBytes(handle.db, runB.id)).toBe(1);
  });

  test("maxSeq is -1 for a run with no logs", () => {
    handle = migratedDatabase();
    const run = insertRun(handle.db, makeRun());
    expect(maxSeq(handle.db, run.id)).toBe(-1);
    expect(totalLogBytes(handle.db, run.id)).toBe(0);
  });
});
