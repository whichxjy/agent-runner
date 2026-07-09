import { describe, expect, test } from "vitest";
import {
  ProviderAuthFailedError,
  ProviderError,
  ProviderNotConfiguredError,
} from "../../../src/core/errors.js";
import { testProvider } from "../../../src/core/providers/provider-test-service.js";
import type {
  HealthCheckable,
  ProviderLookup,
} from "../../../src/core/providers/provider-test-service.js";

function registryOf(...providers: HealthCheckable[]): ProviderLookup {
  const map = new Map(providers.map((p) => [p.name, p]));
  return { get: (name) => map.get(name) };
}

describe("provider-test-service", () => {
  test("returns timing on a successful health check", async () => {
    const registry = registryOf({
      name: "local",
      healthCheck: () => Promise.resolve({ ok: true as const, latencyMs: 12 }),
    });
    await expect(testProvider(registry, "local")).resolves.toEqual({
      provider: "local",
      ok: true,
      latencyMs: 12,
    });
  });

  test("unknown provider throws PROVIDER_NOT_CONFIGURED", async () => {
    await expect(testProvider(registryOf(), "daytona")).rejects.toBeInstanceOf(
      ProviderNotConfiguredError,
    );
  });

  test("passes through a typed provider error", async () => {
    const registry = registryOf({
      name: "daytona",
      healthCheck: () =>
        Promise.reject(new ProviderAuthFailedError("bad key", "daytona")),
    });
    await expect(testProvider(registry, "daytona")).rejects.toBeInstanceOf(
      ProviderAuthFailedError,
    );
  });

  test("wraps an unknown throw as PROVIDER_ERROR", async () => {
    const registry = registryOf({
      name: "daytona",
      healthCheck: () => Promise.reject(new Error("socket hang up")),
    });
    await expect(testProvider(registry, "daytona")).rejects.toBeInstanceOf(
      ProviderError,
    );
  });
});
