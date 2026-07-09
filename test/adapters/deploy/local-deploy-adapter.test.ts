import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalDeployAdapter } from "../../../src/adapters/deploy/local-deploy-adapter.js";
import { AppError } from "../../../src/core/errors.js";

/** LocalDeployAdapter behaviour (docs/design/adapter-interfaces.md §3.1). */

async function makeSourceDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "deploy-src-"));
  await writeFile(join(dir, "index.html"), "<h1>hi</h1>");
  return dir;
}

describe("LocalDeployAdapter", () => {
  it("returns a preview URL for the deployment", async () => {
    const adapter = new LocalDeployAdapter("http://localhost:3000");
    const sourceDir = await makeSourceDir();
    const result = await adapter.deploy({
      deploymentId: "dep_abc",
      runId: "run_1",
      sourceDir,
    });
    expect(result.url).toBe("http://localhost:3000/preview/dep_abc/index.html");
  });

  it("trims trailing slashes from the base URL", async () => {
    const adapter = new LocalDeployAdapter("http://localhost:3000/");
    const sourceDir = await makeSourceDir();
    const result = await adapter.deploy({
      deploymentId: "dep_x",
      runId: "run_1",
      sourceDir,
    });
    expect(result.url).toBe("http://localhost:3000/preview/dep_x/index.html");
  });

  it("emits progress via onLog", async () => {
    const adapter = new LocalDeployAdapter("http://localhost:3000");
    const sourceDir = await makeSourceDir();
    const lines: string[] = [];
    await adapter.deploy({
      deploymentId: "dep_log",
      runId: "run_1",
      sourceDir,
      onLog: (l) => lines.push(l),
    });
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(lines.at(-1)).toContain("dep_log");
  });

  it("throws DEPLOY_ERROR when the source directory is missing", async () => {
    const adapter = new LocalDeployAdapter("http://localhost:3000");
    await expect(
      adapter.deploy({
        deploymentId: "dep_missing",
        runId: "run_1",
        sourceDir: "/no/such/dir",
      }),
    ).rejects.toMatchObject({ code: "DEPLOY_ERROR" });
  });

  it("throws when the source path is a file, not a directory", async () => {
    const adapter = new LocalDeployAdapter("http://localhost:3000");
    const sourceDir = await makeSourceDir();
    await expect(
      adapter.deploy({
        deploymentId: "dep_file",
        runId: "run_1",
        sourceDir: join(sourceDir, "index.html"),
      }),
    ).rejects.toBeInstanceOf(AppError);
  });
});
