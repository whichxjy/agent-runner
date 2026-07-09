import { describe, expect, it } from "vitest";
import {
  DeployRegistry,
  buildDeployRegistry,
} from "../../../src/adapters/deploy/registry.js";
import { loadConfig } from "../../../src/config/env.js";
import type { DeployAdapter } from "../../../src/adapters/deploy/adapter.js";

/** Deploy registry (docs/design/adapter-interfaces.md §3.3). */

function fakeAdapter(name: string): DeployAdapter {
  return { name, deploy: () => Promise.resolve({ url: "http://x" }) };
}

describe("DeployRegistry", () => {
  it("registers and looks up by name", () => {
    const registry = new DeployRegistry();
    registry.register(fakeAdapter("mock"));
    expect(registry.has("mock")).toBe(true);
    expect(registry.get("mock")?.name).toBe("mock");
  });

  it("returns undefined for an unknown target", () => {
    expect(new DeployRegistry().get("nope")).toBeUndefined();
  });
});

describe("buildDeployRegistry", () => {
  it("always registers the local adapter, credential-free", () => {
    const registry = buildDeployRegistry(loadConfig({}));
    expect(registry.has("local")).toBe(true);
  });

  it("does not register cloudflare-pages without credentials", () => {
    const registry = buildDeployRegistry(loadConfig({}));
    expect(registry.has("cloudflare-pages")).toBe(false);
  });

  it("does not register cloudflare-pages with only a partial credential", () => {
    const registry = buildDeployRegistry(loadConfig({ CF_API_TOKEN: "tok" }));
    expect(registry.has("cloudflare-pages")).toBe(false);
  });

  it("registers cloudflare-pages when both credentials are present", () => {
    const registry = buildDeployRegistry(
      loadConfig({ CF_API_TOKEN: "tok", CF_ACCOUNT_ID: "acc" }),
    );
    expect(registry.has("cloudflare-pages")).toBe(true);
  });

  it("derives a localhost preview base URL from a 0.0.0.0 bind", async () => {
    const registry = buildDeployRegistry(
      loadConfig({ HOST: "0.0.0.0", PORT: "3000" }),
    );
    const result = await registry.get("local")!.deploy({
      deploymentId: "dep_1",
      runId: "run_1",
      sourceDir: process.cwd(),
    });
    expect(result.url).toBe("http://localhost:3000/preview/dep_1/index.html");
  });

  it("prefers PUBLIC_BASE_URL when set", async () => {
    const registry = buildDeployRegistry(
      loadConfig({ PUBLIC_BASE_URL: "https://runner.example.com" }),
    );
    const result = await registry.get("local")!.deploy({
      deploymentId: "dep_2",
      runId: "run_1",
      sourceDir: process.cwd(),
    });
    expect(result.url).toBe(
      "https://runner.example.com/preview/dep_2/index.html",
    );
  });
});
