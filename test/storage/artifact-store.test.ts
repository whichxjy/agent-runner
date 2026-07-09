import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createArtifactStore } from "../../src/storage/artifact-store.js";

let dir: string | undefined;

afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

async function tempStore() {
  dir = await mkdtemp(join(tmpdir(), "artifact-store-"));
  return createArtifactStore(dir);
}

/** Read a whole read stream into a string. */
function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (c: Buffer) => chunks.push(c));
    stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    stream.on("error", reject);
  });
}

describe("artifact-store", () => {
  test("writes then reads back bytes for a run-relative path", async () => {
    const store = await tempStore();
    await store.write("run_1", "output/index.html", "<h1>hi</h1>");
    expect(await store.size("run_1", "output/index.html")).toBe(11);
    const content = await readAll(
      store.createReadStream("run_1", "output/index.html"),
    );
    expect(content).toBe("<h1>hi</h1>");
  });

  test("size is undefined for a missing file", async () => {
    const store = await tempStore();
    expect(await store.size("run_1", "nope.txt")).toBeUndefined();
  });

  test("rejects path traversal outside the run directory", async () => {
    const store = await tempStore();
    await expect(store.write("run_1", "../escape.txt", "x")).rejects.toThrow(
      /escapes run directory/,
    );
  });

  test("rejects absolute paths", async () => {
    const store = await tempStore();
    await expect(store.write("run_1", "/etc/passwd", "x")).rejects.toThrow(
      /must be relative/,
    );
  });

  test("isolates runs under separate directories", async () => {
    const store = await tempStore();
    await store.write("run_a", "f.txt", "a");
    expect(await store.size("run_b", "f.txt")).toBeUndefined();
  });
});
