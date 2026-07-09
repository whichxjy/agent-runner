import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { LocalProvider } from "../../src/adapters/runtime/local-provider.js";
import { STUB_AGENT_PATH } from "../../src/config/agent-templates.js";
import type { RuntimeHandle } from "../../src/adapters/runtime/provider.js";

/**
 * Runs the demo stub agent through the LocalProvider exactly as the executor
 * will: inject the script via uploadFile, exec it with the prompt as a discrete
 * argv element, then collect its workspace-root artifacts.
 */

const STUB_SRC = fileURLToPath(
  new URL("../../src/agent-stub/stub-agent.mjs", import.meta.url),
);

const provider = new LocalProvider();
let handles: RuntimeHandle[] = [];

async function provisionWithStub(): Promise<RuntimeHandle> {
  const h = await provider.create({
    runId: `run_${Math.random().toString(36).slice(2)}`,
  });
  handles.push(h);
  const script = await readFile(STUB_SRC);
  await provider.uploadFile(h, STUB_AGENT_PATH, script);
  return h;
}

afterEach(async () => {
  for (const h of handles) await provider.destroy(h);
  handles = [];
});

describe("stub-agent", () => {
  it("runs, streams logs, and writes output artifacts", async () => {
    const h = await provisionWithStub();
    const stdout: string[] = [];
    const result = await provider.exec(h, {
      command: ["node", STUB_AGENT_PATH, "build me a landing page"],
      onOutput: (c) => {
        if (c.stream === "stdout") stdout.push(c.data);
      },
    });

    expect(result.exitCode).toBe(0);
    expect(stdout.join("")).toContain("stub-agent: done");

    const files = await provider.listFiles(h, ".");
    // The stub script sits under AGENT_TOOLING_DIR, which the run's artifact
    // collector excludes; this unfiltered listFiles only sees the outputs.
    expect(files).toContain("index.html");
    expect(files).toContain("result.json");

    const html = (await provider.downloadFile(h, "index.html")).toString(
      "utf8",
    );
    expect(html).toContain("build me a landing page");

    const json = JSON.parse(
      (await provider.downloadFile(h, "result.json")).toString("utf8"),
    ) as Record<string, unknown>;
    expect(json).toMatchObject({
      agent: "stub",
      prompt: "build me a landing page",
    });
  });

  it("escapes HTML in the prompt", async () => {
    const h = await provisionWithStub();
    await provider.exec(h, {
      command: ["node", STUB_AGENT_PATH, "<script>alert(1)</script>"],
    });
    const html = (await provider.downloadFile(h, "index.html")).toString(
      "utf8",
    );
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("honours STUB_EXIT_CODE for the failure path", async () => {
    const h = await provisionWithStub();
    const result = await provider.exec(h, {
      command: ["node", STUB_AGENT_PATH, "x"],
      env: { STUB_EXIT_CODE: "2" },
    });
    expect(result.exitCode).toBe(2);
    // Output is still written before the forced non-zero exit (partial-output path).
    const files = await provider.listFiles(h, ".");
    expect(files).toContain("index.html");
  });
});
