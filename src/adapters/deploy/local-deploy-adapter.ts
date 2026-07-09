import { stat } from "node:fs/promises";
import { DeployError } from "../../core/errors.js";
import type { DeployAdapter, DeployInput, DeployResult } from "./adapter.js";

/**
 * `LocalDeployAdapter` — mandatory, credential-free deploy target
 * (docs/design/adapter-interfaces.md §3.1).
 *
 * "Publishing" is just exposing the already-persisted artifact directory over
 * the HTTP `GET /preview/:deploymentId/*` route (API layer). The
 * `deploymentId → sourceDir` mapping is carried on the deployment row
 * (`run_id` + `artifact_path`), so this adapter holds no state: it validates the
 * source directory exists and returns the preview URL.
 *
 * Reachable only from the host unless tunnelled (documented trade-off).
 */
export class LocalDeployAdapter implements DeployAdapter {
  readonly name = "local";

  /**
   * @param baseUrl Public base URL for preview links (from `PUBLIC_BASE_URL`, or
   *   a host-derived default). Trailing slashes are trimmed.
   */
  constructor(private readonly baseUrl: string) {}

  async deploy(input: DeployInput): Promise<DeployResult> {
    input.onLog?.(
      `Publishing ${input.sourceDir} as deployment ${input.deploymentId}.`,
    );

    let stats;
    try {
      stats = await stat(input.sourceDir);
    } catch (err) {
      throw new DeployError(
        `Source directory not found: ${(err as Error).message}`,
        this.name,
      );
    }
    if (!stats.isDirectory()) {
      throw new DeployError(
        `Source path is not a directory: ${input.sourceDir}`,
        this.name,
      );
    }

    const base = this.baseUrl.replace(/\/+$/, "");
    const url = `${base}/preview/${input.deploymentId}/index.html`;
    input.onLog?.(`Published at ${url}.`);
    return { url };
  }
}
