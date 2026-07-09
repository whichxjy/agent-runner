import { describe, expect, it } from "vitest";
import {
  ProviderRegistry,
  buildProviderRegistry,
} from "../../../src/adapters/runtime/registry.js";
import { loadConfig } from "../../../src/config/env.js";
import type { RuntimeProvider } from "../../../src/adapters/runtime/provider.js";

/** Provider registry (docs/design/adapter-interfaces.md §2.3). */

function fakeProvider(name: string): RuntimeProvider {
  return {
    name,
    healthCheck: () => Promise.resolve({ ok: true, latencyMs: 0 }),
    create: () => Promise.resolve({ id: "x", raw: {} }),
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    destroy: () => Promise.resolve(),
    exec: () => Promise.resolve({ exitCode: 0 }),
    uploadFile: () => Promise.resolve(),
    downloadFile: () => Promise.resolve(Buffer.alloc(0)),
    listFiles: () => Promise.resolve([]),
  };
}

describe("ProviderRegistry", () => {
  it("registers and looks up by name", () => {
    const registry = new ProviderRegistry();
    registry.register(fakeProvider("mock"));
    expect(registry.has("mock")).toBe(true);
    expect(registry.get("mock")?.name).toBe("mock");
    expect(registry.names()).toEqual(["mock"]);
  });

  it("returns undefined for an unknown provider", () => {
    expect(new ProviderRegistry().get("nope")).toBeUndefined();
  });

  it("allows a mock to replace a provider (swappability)", () => {
    const registry = new ProviderRegistry();
    registry.register(fakeProvider("local"));
    const mock = fakeProvider("local");
    registry.register(mock);
    expect(registry.get("local")).toBe(mock);
  });
});

describe("buildProviderRegistry", () => {
  it("always registers the local provider, credential-free", () => {
    const config = loadConfig({});
    const registry = buildProviderRegistry(config);
    expect(registry.has("local")).toBe(true);
    expect(registry.get("local")?.name).toBe("local");
  });

  it("does not register daytona without credentials", () => {
    const registry = buildProviderRegistry(loadConfig({}));
    expect(registry.has("daytona")).toBe(false);
  });

  it("registers daytona when DAYTONA_API_KEY is configured", () => {
    const registry = buildProviderRegistry(
      loadConfig({ DAYTONA_API_KEY: "test-key" }),
    );
    expect(registry.has("daytona")).toBe(true);
    expect(registry.get("daytona")?.name).toBe("daytona");
  });
});
