import {
  AppError,
  ProviderError,
  ProviderNotConfiguredError,
} from "../errors.js";

/**
 * Provider connectivity test (docs/design/api-design.md §4, adapter §2.3).
 *
 * Backs `POST /providers/test`: resolve the named provider from the registry
 * (unknown/disabled → `PROVIDER_NOT_CONFIGURED`), run its lightweight
 * authenticated `healthCheck`, and normalise the outcome. Provider adapters
 * throw typed {@link AppError}s (`PROVIDER_AUTH_FAILED`, `PROVIDER_UNREACHABLE`);
 * anything else is wrapped as a generic `PROVIDER_ERROR` so no raw adapter error
 * leaks out.
 *
 * The service depends only on this minimal port, not on the concrete provider
 * registry (Phase 3), so it stays unit-testable in isolation.
 */

/** The slice of a RuntimeProvider this service needs. */
export interface HealthCheckable {
  readonly name: string;
  healthCheck(): Promise<{ ok: true; latencyMs: number }>;
}

/** Provider lookup port; the real registry (Phase 3) implements it. */
export interface ProviderLookup {
  get(name: string): HealthCheckable | undefined;
}

export interface ProviderTestResult {
  provider: string;
  ok: true;
  latencyMs: number;
}

/**
 * Run the health check for `providerName`. Resolves with timing on success;
 * throws a typed {@link AppError} on failure (never a raw adapter error).
 */
export async function testProvider(
  registry: ProviderLookup,
  providerName: string,
): Promise<ProviderTestResult> {
  const provider = registry.get(providerName);
  if (!provider) throw new ProviderNotConfiguredError(providerName);

  try {
    const { latencyMs } = await provider.healthCheck();
    return { provider: providerName, ok: true, latencyMs };
  } catch (err) {
    // Typed provider errors pass through; unknowns become a generic PROVIDER_ERROR.
    if (err instanceof AppError) throw err;
    throw new ProviderError(
      err instanceof Error ? err.message : "Provider health check failed.",
      providerName,
    );
  }
}
