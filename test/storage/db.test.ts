import { afterEach, describe, expect, test } from "vitest";
import { migratedDatabase, makeRun } from "./helpers.js";
import type { Handle } from "../../src/storage/db.js";
import { insertRun } from "../../src/storage/repositories/run-repository.js";
import { newRunId } from "../../src/storage/ids.js";
import { appendLog } from "../../src/storage/repositories/run-log-repository.js";

let handle: Handle | undefined;

afterEach(() => {
  handle?.close();
  handle = undefined;
});

describe("createDatabase", () => {
  test("enables foreign key enforcement", () => {
    handle = migratedDatabase();
    const row = handle.sqlite.pragma("foreign_keys", { simple: true });
    expect(row).toBe(1);
  });

  test("rejects a log row referencing a non-existent run (FK enforced)", () => {
    handle = migratedDatabase();
    expect(() =>
      appendLog(handle!.db, {
        runId: newRunId(),
        seq: 0,
        timestamp: new Date(),
        stream: "stdout",
        content: "orphan",
      }),
    ).toThrow(/FOREIGN KEY/i);
  });

  test("round-trips a run with epoch-ms timestamps and JSON columns", () => {
    handle = migratedDatabase();
    const created = new Date("2026-07-08T00:00:00.000Z");
    const inserted = insertRun(
      handle.db,
      makeRun({
        createdAt: created,
        envJson: { FOO: "bar" },
        secretRefsJson: ["ANTHROPIC_API_KEY"],
        artifactPathsJson: ["output/**"],
      }),
    );
    expect(inserted.createdAt).toEqual(created);
    expect(inserted.envJson).toEqual({ FOO: "bar" });
    expect(inserted.secretRefsJson).toEqual(["ANTHROPIC_API_KEY"]);
    expect(inserted.artifactPathsJson).toEqual(["output/**"]);
  });
});
