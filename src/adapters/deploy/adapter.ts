/**
 * `DeployAdapter` — the pluggable "where artifacts are published" boundary
 * (docs/design/adapter-interfaces.md §3).
 *
 * Publishes a local directory of persisted artifacts to a public URL. The
 * runtime is gone by deploy time, so adapters read only from persisted bytes.
 * The interface is deliberately tiny: directory in, URL out. All lifecycle
 * (CAS `pending → deploying → …`, audit) stays in the core deploy task.
 */

export interface DeployInput {
  /** The unguessable capability credential identifying this deployment (§5). */
  deploymentId: string;
  runId: string;
  /** Absolute path to the directory to publish (resolved from persisted artifacts). */
  sourceDir: string;
  /** Progress/log lines, appended to the deployment record. */
  onLog?: (line: string) => void;
}

export interface DeployResult {
  /** Public preview/deploy URL. */
  url: string;
}

export interface DeployAdapter {
  /** Registry key: "local" | "cloudflare-pages". */
  readonly name: string;
  deploy(input: DeployInput): Promise<DeployResult>;
}
