import { DaytonaProvider } from "./daytona-provider.js";
import { LocalProvider } from "./local-provider.js";
import type { Config } from "../../config/env.js";
import type { RuntimeProvider } from "./provider.js";

/**
 * Runtime provider registry (docs/design/adapter-interfaces.md §2.3).
 *
 * Builds a `name → RuntimeProvider` map at startup from enabled config. A run's
 * `provider` field selects the instance. The local provider is always present
 * (credential-free, §2.2); cloud providers are opt-in and only registered when
 * their credentials are configured, so the local path never requires cloud env.
 *
 * The lookup surface matches the `ProviderLookup` port the provider-test-service
 * already depends on, keeping the core provider-agnostic.
 */
export class ProviderRegistry {
  private readonly providers = new Map<string, RuntimeProvider>();

  register(provider: RuntimeProvider): void {
    this.providers.set(provider.name, provider);
  }

  /** Look up a provider by name; `undefined` when unknown or disabled. */
  get(name: string): RuntimeProvider | undefined {
    return this.providers.get(name);
  }

  has(name: string): boolean {
    return this.providers.has(name);
  }

  /** Registered provider names, for diagnostics/listing. */
  names(): string[] {
    return [...this.providers.keys()];
  }
}

/**
 * Build the runtime provider registry from operator config. `local` is always
 * registered; `daytona` is registered only when `DAYTONA_API_KEY` is present.
 */
export function buildProviderRegistry(config: Config): ProviderRegistry {
  const registry = new ProviderRegistry();
  registry.register(new LocalProvider());

  if (config.daytona.apiKey) {
    registry.register(
      new DaytonaProvider({
        apiKey: config.daytona.apiKey,
        image: config.daytona.image,
      }),
    );
  }

  return registry;
}
