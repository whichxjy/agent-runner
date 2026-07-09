import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { migratedDatabase, makeRun } from "../../storage/helpers.js";
import type { Handle } from "../../../src/storage/db.js";
import { createArtifactStore } from "../../../src/storage/artifact-store.js";
import type { ArtifactStore } from "../../../src/storage/artifact-store.js";
import { insertRun } from "../../../src/storage/repositories/run-repository.js";
import { listArtifactsForRun } from "../../../src/storage/repositories/artifact-repository.js";
import {
  ArtifactCapExceededError,
  collectArtifacts,
  inferContentType,
} from "../../../src/core/runs/artifact-collector.js";
import type { ArtifactCandidate } from "../../../src/core/runs/artifact-collector.js";
import { Redactor } from "../../../src/core/secrets/redactor.js";

let handle: Handle | undefined;
let dir: string | undefined;

afterEach(async () => {
  handle?.close();
  handle = undefined;
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

async function setup(): Promise<{
  h: Handle;
  store: ArtifactStore;
  runId: string;
}> {
  const h = migratedDatabase();
  const run = insertRun(h.db, makeRun());
  dir = await mkdtemp(join(tmpdir(), "artifact-collector-"));
  return { h, store: createArtifactStore(dir), runId: run.id };
}

function candidate(path: string, data: Buffer | string): ArtifactCandidate {
  return { path, read: () => Promise.resolve(Buffer.from(data)) };
}

describe("collectArtifacts", () => {
  test("writes bytes and metadata rows within the cap", async () => {
    const { h, store, runId } = await setup();
    handle = h;

    const rows = await collectArtifacts(h.db, store, runId, [
      candidate("output/index.html", "<h1>hi</h1>"),
      candidate("output/app.js", "console.log(1)"),
    ]);

    expect(rows).toHaveLength(2);
    expect(await store.size(runId, "output/index.html")).toBe(11);
    const meta = listArtifactsForRun(h.db, runId);
    expect(meta.map((m) => [m.path, m.size, m.contentType])).toEqual([
      ["output/app.js", 14, "text/javascript"],
      ["output/index.html", 11, "text/html"],
    ]);
  });

  test("redacts registered secrets in text artifacts, leaves binary intact", async () => {
    const { h, store, runId } = await setup();
    handle = h;
    const redactor = new Redactor();
    redactor.register("super-secret-token");
    // Invalid UTF-8 (0xff) marks this buffer as binary content.
    const binary = Buffer.from([0xff, 0x00, 0x12, 0x34]);

    await collectArtifacts(
      h.db,
      store,
      runId,
      [
        candidate("output/notes.txt", "leaked super-secret-token here"),
        candidate("output/blob.bin", binary),
      ],
      { redactor },
    );

    const text = await readFile(
      join(store.runDir(runId), "output/notes.txt"),
      "utf8",
    );
    expect(text).toBe("leaked [REDACTED] here");
    expect(
      await readFile(join(store.runDir(runId), "output/blob.bin")),
    ).toEqual(binary);
  });

  test("the cap applies to redacted sizes", async () => {
    const { h, store, runId } = await setup();
    handle = h;
    const redactor = new Redactor();
    const secret = "x".repeat(100);
    redactor.register(secret);

    // Raw content exceeds the cap, but the redacted form fits.
    const rows = await collectArtifacts(
      h.db,
      store,
      runId,
      [candidate("output/notes.txt", `key=${secret}`)],
      { redactor, maxBytes: 20 },
    );
    expect(rows[0]?.size).toBe("key=[REDACTED]".length);
  });

  test("returns empty for no candidates", async () => {
    const { h, store, runId } = await setup();
    handle = h;
    expect(await collectArtifacts(h.db, store, runId, [])).toEqual([]);
  });

  test("persists nothing when the total exceeds the cap", async () => {
    const { h, store, runId } = await setup();
    handle = h;

    await expect(
      collectArtifacts(
        h.db,
        store,
        runId,
        [candidate("a.txt", "12345"), candidate("b.txt", "678901")],
        { maxBytes: 10 },
      ),
    ).rejects.toThrow(ArtifactCapExceededError);

    // Nothing written: no metadata rows, no bytes on disk (even for the first file).
    expect(listArtifactsForRun(h.db, runId)).toEqual([]);
    expect(await store.size(runId, "a.txt")).toBeUndefined();
    expect(await store.size(runId, "b.txt")).toBeUndefined();
  });

  test("accepts a total exactly at the cap", async () => {
    const { h, store, runId } = await setup();
    handle = h;
    const rows = await collectArtifacts(
      h.db,
      store,
      runId,
      [candidate("a.txt", "1234567890")],
      { maxBytes: 10 },
    );
    expect(rows).toHaveLength(1);
  });
});

describe("inferContentType", () => {
  test("maps known extensions", () => {
    expect(inferContentType("index.html")).toBe("text/html");
    expect(inferContentType("a/b/style.CSS")).toBe("text/css");
    expect(inferContentType("data.json")).toBe("application/json");
  });

  test("falls back to octet-stream for unknown extensions", () => {
    expect(inferContentType("mystery.xyz")).toBe("application/octet-stream");
    expect(inferContentType("noext")).toBe("application/octet-stream");
  });
});
