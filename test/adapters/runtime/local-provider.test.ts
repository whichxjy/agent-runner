import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { LocalProvider } from "../../../src/adapters/runtime/local-provider.js";
import { AppError } from "../../../src/core/errors.js";
import type { RuntimeHandle } from "../../../src/adapters/runtime/provider.js";

/**
 * LocalProvider behaviour (docs/design/adapter-interfaces.md §2.1). Every test
 * destroys its runtime so no tmp workspace leaks between cases.
 */

const provider = new LocalProvider();
let handles: RuntimeHandle[] = [];

async function createRuntime(): Promise<RuntimeHandle> {
  const h = await provider.create({
    runId: `run_${Math.random().toString(36).slice(2)}`,
  });
  handles.push(h);
  return h;
}

afterEach(async () => {
  for (const h of handles) await provider.destroy(h);
  handles = [];
});

describe("LocalProvider", () => {
  it("passes a health check with a latency", async () => {
    const result = await provider.healthCheck();
    expect(result.ok).toBe(true);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("produces a plain-serializable handle that round-trips through JSON", async () => {
    const h = await createRuntime();
    const revived = JSON.parse(JSON.stringify(h)) as RuntimeHandle;
    // A revived handle (as after a restart) is still usable for destroy.
    await expect(provider.destroy(revived)).resolves.toBeUndefined();
  });

  it("execs a command and streams stdout", async () => {
    const h = await createRuntime();
    const chunks: string[] = [];
    const result = await provider.exec(h, {
      command: ["node", "-e", "process.stdout.write('hello')"],
      onOutput: (c) => {
        if (c.stream === "stdout") chunks.push(c.data);
      },
    });
    expect(result.exitCode).toBe(0);
    expect(chunks.join("")).toBe("hello");
  });

  it("surfaces a non-zero exit code", async () => {
    const h = await createRuntime();
    const result = await provider.exec(h, {
      command: ["node", "-e", "process.exit(3)"],
    });
    expect(result.exitCode).toBe(3);
  });

  it("passes env vars into the process", async () => {
    const h = await createRuntime();
    const chunks: string[] = [];
    await provider.exec(h, {
      command: ["node", "-e", "process.stdout.write(process.env.FOO || '')"],
      env: { FOO: "bar" },
      onOutput: (c) => chunks.push(c.data),
    });
    expect(chunks.join("")).toBe("bar");
  });

  it("kills the process on abort and reports a non-zero exit", async () => {
    const h = await createRuntime();
    const controller = new AbortController();
    const promise = provider.exec(h, {
      command: ["node", "-e", "setTimeout(() => {}, 60000)"],
      signal: controller.signal,
    });
    controller.abort();
    const result = await promise;
    expect(result.exitCode).not.toBe(0);
  });

  it("rejects an empty command", async () => {
    const h = await createRuntime();
    await expect(provider.exec(h, { command: [] })).rejects.toBeInstanceOf(
      AppError,
    );
  });

  it("uploads, downloads, and lists files", async () => {
    const h = await createRuntime();
    await provider.uploadFile(h, "output/index.html", "<h1>hi</h1>");
    await provider.uploadFile(h, "output/nested/data.json", '{"a":1}');

    const bytes = await provider.downloadFile(h, "output/index.html");
    expect(bytes.toString("utf8")).toBe("<h1>hi</h1>");

    const files = await provider.listFiles(h, "output");
    expect(files).toEqual(["output/index.html", "output/nested/data.json"]);
  });

  it("lists an empty array for a missing directory", async () => {
    const h = await createRuntime();
    expect(await provider.listFiles(h, "does-not-exist")).toEqual([]);
  });

  it("refuses path traversal on upload", async () => {
    const h = await createRuntime();
    await expect(
      provider.uploadFile(h, "../escape.txt", "nope"),
    ).rejects.toBeInstanceOf(AppError);
  });

  it("destroy removes the workspace and is idempotent", async () => {
    const h = await provider.create({ runId: "run_destroy" });
    await provider.uploadFile(h, "f.txt", "x");
    const raw = h.raw as { workspacePath: string };
    await provider.destroy(h);
    await expect(readFile(`${raw.workspacePath}/f.txt`)).rejects.toThrow();
    // Second destroy is a no-op, not an error.
    await expect(provider.destroy(h)).resolves.toBeUndefined();
  });

  it("does not expose getPreviewUrl", () => {
    expect("getPreviewUrl" in provider).toBe(false);
  });
});
