import { CloudflarePagesAdapter } from "./cloudflare-pages-adapter.js";
import { LocalDeployAdapter } from "./local-deploy-adapter.js";
import type { Config } from "../../config/env.js";
import type { DeployAdapter } from "./adapter.js";

/**
 * Deploy adapter registry (docs/design/adapter-interfaces.md §3.3).
 *
 * Builds a `name → DeployAdapter` map at startup from enabled config.
 * `POST /deployments` selects by `deployTarget`. `local` is always present
 * (credential-free, §5); cloud targets are opt-in and only registered when
 * their credentials are configured.
 */
export class DeployRegistry {
  private readonly adapters = new Map<string, DeployAdapter>();

  register(adapter: DeployAdapter): void {
    this.adapters.set(adapter.name, adapter);
  }

  /** Look up an adapter by name; `undefined` when unknown or disabled. */
  get(name: string): DeployAdapter | undefined {
    return this.adapters.get(name);
  }

  has(name: string): boolean {
    return this.adapters.has(name);
  }

  /** Registered deploy target names, for diagnostics/listing. */
  names(): string[] {
    return [...this.adapters.keys()];
  }
}

/**
 * The public base URL used to build local preview links. Prefers the operator's
 * `PUBLIC_BASE_URL`; otherwise derives one from the bound host/port. A `0.0.0.0`
 * bind is rewritten to `localhost` so the link is dereferenceable.
 */
function localPreviewBaseUrl(config: Config): string {
  if (config.server.publicBaseUrl) return config.server.publicBaseUrl;
  const host =
    config.server.host === "0.0.0.0" || config.server.host === "::"
      ? "localhost"
      : config.server.host;
  return `http://${host}:${config.server.port}`;
}

/**
 * Build the deploy registry from operator config. `local` is always registered;
 * `cloudflare-pages` is registered only when its credentials are present.
 */
export function buildDeployRegistry(config: Config): DeployRegistry {
  const registry = new DeployRegistry();
  registry.register(new LocalDeployAdapter(localPreviewBaseUrl(config)));

  const { apiToken, accountId, project } = config.cloudflarePages;
  if (apiToken && accountId) {
    registry.register(
      new CloudflarePagesAdapter({ apiToken, accountId, project }),
    );
  }

  return registry;
}
