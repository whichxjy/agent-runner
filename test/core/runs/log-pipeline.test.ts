import { afterEach, describe, expect, test } from "vitest";
import { migratedDatabase, makeRun } from "../../storage/helpers.js";
import type { Handle } from "../../../src/storage/db.js";
import { insertRun } from "../../../src/storage/repositories/run-repository.js";
import { queryLogs } from "../../../src/storage/repositories/run-log-repository.js";
import { LogPipeline } from "../../../src/core/runs/log-pipeline.js";
import { Redactor } from "../../../src/core/secrets/redactor.js";

let handle: Handle | undefined;

afterEach(() => {
  handle?.close();
  handle = undefined;
});

function setup(): { handle: Handle; runId: string } {
  const h = migratedDatabase();
  const run = insertRun(h.db, makeRun());
  return { handle: h, runId: run.id };
}

describe("LogPipeline", () => {
  test("assigns monotonic seq and persists chunks in order", () => {
    const { handle: h, runId } = setup();
    handle = h;
    const pipe = LogPipeline.forRun(h.db, runId, new Redactor());

    expect(pipe.append("stdout", "one")).toBe(0);
    expect(pipe.append("stderr", "two")).toBe(1);
    expect(pipe.append("system", "three")).toBe(2);

    const logs = queryLogs(h.db, runId, { limit: 10 });
    expect(logs.map((l) => [l.seq, l.stream, l.content])).toEqual([
      [0, "stdout", "one"],
      [1, "stderr", "two"],
      [2, "system", "three"],
    ]);
  });

  test("redacts content before persisting", () => {
    const { handle: h, runId } = setup();
    handle = h;
    const redactor = new Redactor(3);
    redactor.register("sk-secret-123");
    const pipe = LogPipeline.forRun(h.db, runId, redactor);

    pipe.append("stdout", "using sk-secret-123 now");

    const [log] = queryLogs(h.db, runId, { limit: 10 });
    expect(log.content).toBe("using [REDACTED] now");
    expect(log.content).not.toContain("sk-secret-123");
  });

  test("writes one truncation notice and drops further chunks at the cap", () => {
    const { handle: h, runId } = setup();
    handle = h;
    // Cap at 10 chars.
    const pipe = LogPipeline.forRun(h.db, runId, new Redactor(), {
      maxBytes: 10,
    });

    expect(pipe.append("stdout", "12345")).toBe(0); // total 5
    expect(pipe.append("stdout", "67890")).toBe(1); // total 10 (exactly at cap)
    // Next chunk would exceed → truncation notice, chunk dropped.
    expect(pipe.append("stdout", "overflow")).toBeUndefined();
    expect(pipe.isTruncated).toBe(true);
    // Subsequent appends are silent no-ops (no second notice).
    expect(pipe.append("stdout", "more")).toBeUndefined();

    const logs = queryLogs(h.db, runId, { limit: 10 });
    expect(logs).toHaveLength(3);
    expect(logs[2].stream).toBe("system");
    expect(logs[2].content).toMatch(/truncated/i);
  });

  test("seeds seq and byte total from existing logs (restart-safe)", () => {
    const { handle: h, runId } = setup();
    handle = h;
    const first = LogPipeline.forRun(h.db, runId, new Redactor());
    first.append("stdout", "before restart");

    // A fresh pipeline for the same run resumes seq after the persisted max.
    const resumed = LogPipeline.forRun(h.db, runId, new Redactor());
    expect(resumed.bytesWritten).toBe("before restart".length);
    expect(resumed.append("stdout", "after")).toBe(1);
  });
});
