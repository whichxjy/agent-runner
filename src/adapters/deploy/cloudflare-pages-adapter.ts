import { Buffer } from "node:buffer";
import { readFile, readdir } from "node:fs/promises";
import { extname, join, posix } from "node:path";
import { hash as blake3 } from "blake3-wasm";
import { DeployError } from "../../core/errors.js";
import { inferContentType } from "../../core/runs/artifact-collector.js";
import type { DeployAdapter, DeployInput, DeployResult } from "./adapter.js";

/**
 * `CloudflarePagesAdapter` — real cloud deploy target
 * (docs/design/adapter-interfaces.md §3.2,
 * docs/decisions/deploy-target-selection.md).
 *
 * Publishes the artifact directory with the Pages **Direct Upload** flow, the
 * same wire protocol wrangler speaks (workers-sdk `pages/upload.ts`):
 *
 *   1. lazily create the project when absent (plan resolved decision;
 *      `CF_PAGES_PROJECT` overrides the derived default name),
 *   2. `GET  …/pages/projects/:name/upload-token` → short-lived asset JWT,
 *   3. `POST /pages/assets/check-missing` → hashes the CDN already holds,
 *   4. `POST /pages/assets/upload` the missing files (base64, batched),
 *   5. `POST /pages/assets/upsert-hashes` (cache freshness; non-fatal),
 *   6. `POST …/deployments` with a `manifest` of `path → hash`,
 *   7. poll the deployment until its `deploy` stage succeeds.
 *
 * File identity is wrangler's content address: `blake3(base64(contents) +
 * extension)` hex-encoded and truncated to 32 chars — the server recomputes
 * it, so the formula must match exactly.
 */

const API_BASE = "https://api.cloudflare.com/client/v4";

/** Pages rejects individual assets larger than 25 MiB. */
const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** Upload batch bounds, mirroring wrangler's bucket limits. */
const MAX_BATCH_BYTES = 40 * 1024 * 1024;
const MAX_BATCH_FILES = 2000;

/**
 * Root-level names Pages treats as configuration, not content. wrangler
 * strips them from the upload manifest; we skip them and say so in the log.
 */
const RESERVED_ROOT_FILES = new Set([
  "_headers",
  "_redirects",
  "_routes.json",
  "_worker.js",
]);

export interface CloudflarePagesConfig {
  apiToken: string;
  accountId: string;
  /** Pages project name; when omitted a deterministic default is derived. */
  project?: string | undefined;
}

/** Test seams; production code uses the defaults. */
export interface CloudflarePagesAdapterOptions {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
}

/** Cloudflare v4 response envelope. */
interface CfEnvelope<T> {
  success: boolean;
  errors?: { code: number; message: string }[];
  result: T;
}

interface CfDeployment {
  id: string;
  url: string;
  latest_stage?: { name: string; status: string } | null;
}

interface UploadEntry {
  /** Posix-style path relative to the source dir, without a leading slash. */
  relPath: string;
  hash: string;
  base64: string;
  contentType: string;
}

export class CloudflarePagesAdapter implements DeployAdapter {
  readonly name = "cloudflare-pages";

  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly pollIntervalMs: number;
  private readonly pollTimeoutMs: number;

  constructor(
    private readonly config: CloudflarePagesConfig,
    options: CloudflarePagesAdapterOptions = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep =
      options.sleep ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.pollIntervalMs = options.pollIntervalMs ?? 2000;
    this.pollTimeoutMs = options.pollTimeoutMs ?? 120_000;
  }

  /**
   * The project name: operator override, or a deterministic per-account
   * default. `<project>.pages.dev` subdomains are globally unique, so the
   * default mixes in an account-id prefix to avoid colliding with other
   * accounts' projects.
   */
  private projectName(): string {
    return (
      this.config.project ??
      `agent-runner-${this.config.accountId.slice(0, 8).toLowerCase()}`
    );
  }

  async deploy(input: DeployInput): Promise<DeployResult> {
    const log = input.onLog ?? (() => {});
    const project = this.projectName();

    const entries = await this.readSourceDir(input.sourceDir, log);
    if (entries.length === 0) {
      throw new DeployError(
        `Source directory has no deployable files: ${input.sourceDir}`,
        this.name,
      );
    }

    await this.ensureProject(project, log);

    const jwt = await this.fetchUploadToken(project);
    await this.uploadAssets(project, jwt, entries, log);

    const deployment = await this.createDeployment(project, entries, log);
    await this.waitUntilLive(project, deployment.id, log);

    log(`Published at ${deployment.url}.`);
    return { url: deployment.url };
  }

  /** Walk the source dir into upload entries (hash + base64 content). */
  private async readSourceDir(
    root: string,
    log: (line: string) => void,
  ): Promise<UploadEntry[]> {
    const relPaths: string[] = [];
    const walk = async (dir: string, relDir: string): Promise<void> => {
      let dirents;
      try {
        dirents = await readdir(dir, { withFileTypes: true });
      } catch (err) {
        throw new DeployError(
          `Cannot read source directory: ${(err as Error).message}`,
          this.name,
        );
      }
      for (const dirent of dirents) {
        const rel = relDir ? posix.join(relDir, dirent.name) : dirent.name;
        if (dirent.isDirectory()) {
          await walk(join(dir, dirent.name), rel);
        } else if (dirent.isFile()) {
          if (RESERVED_ROOT_FILES.has(rel)) {
            log(`Skipping reserved Pages config file: ${rel}.`);
            continue;
          }
          relPaths.push(rel);
        }
      }
    };
    await walk(root, "");

    const entries: UploadEntry[] = [];
    for (const relPath of relPaths.sort()) {
      const contents = await readFile(join(root, ...relPath.split("/")));
      if (contents.length > MAX_FILE_BYTES) {
        throw new DeployError(
          `File exceeds the 25 MiB Pages asset limit: ${relPath}`,
          this.name,
        );
      }
      const base64 = contents.toString("base64");
      const extension = extname(relPath).substring(1);
      entries.push({
        relPath,
        base64,
        contentType: inferContentType(relPath),
        // wrangler's content address; the server recomputes and verifies it.
        hash: (blake3(base64 + extension) as Buffer)
          .toString("hex")
          .slice(0, 32),
      });
    }
    return entries;
  }

  /** Lazily create the Pages project when it does not exist yet. */
  private async ensureProject(
    project: string,
    log: (line: string) => void,
  ): Promise<void> {
    const existing = await this.api<unknown>(
      `/accounts/${this.config.accountId}/pages/projects/${project}`,
      {},
      { allow404: true },
    );
    if (existing !== undefined) return;

    log(`Creating Cloudflare Pages project "${project}".`);
    await this.api(`/accounts/${this.config.accountId}/pages/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: project, production_branch: "main" }),
    });
  }

  private async fetchUploadToken(project: string): Promise<string> {
    const result = await this.api<{ jwt: string }>(
      `/accounts/${this.config.accountId}/pages/projects/${project}/upload-token`,
    );
    return result.jwt;
  }

  /** check-missing → upload batches → upsert-hashes. */
  private async uploadAssets(
    project: string,
    jwt: string,
    entries: UploadEntry[],
    log: (line: string) => void,
  ): Promise<void> {
    const hashes = entries.map((e) => e.hash);
    const missing = new Set(
      await this.api<string[]>(`/pages/assets/check-missing`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify({ hashes }),
      }),
    );

    const toUpload = entries.filter((e) => missing.has(e.hash));
    log(
      `Uploading ${toUpload.length} of ${entries.length} files ` +
        `(${entries.length - toUpload.length} already on the CDN).`,
    );

    for (const batch of batchBySize(toUpload)) {
      await this.api(`/pages/assets/upload`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify(
          batch.map((e) => ({
            key: e.hash,
            value: e.base64,
            metadata: { contentType: e.contentType },
            base64: true,
          })),
        ),
      });
    }

    // Freshness bookkeeping only — a failure degrades future upload caching,
    // not this deployment (wrangler warns and continues likewise).
    try {
      await this.api(`/pages/assets/upsert-hashes`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify({ hashes }),
      });
    } catch (err) {
      log(`Warning: failed to upsert asset hashes: ${(err as Error).message}`);
    }
  }

  private async createDeployment(
    project: string,
    entries: UploadEntry[],
    log: (line: string) => void,
  ): Promise<CfDeployment> {
    const manifest = Object.fromEntries(
      entries.map((e) => [`/${e.relPath}`, e.hash]),
    );
    const form = new FormData();
    form.append("manifest", JSON.stringify(manifest));

    log(`Creating deployment on project "${project}".`);
    return this.api<CfDeployment>(
      `/accounts/${this.config.accountId}/pages/projects/${project}/deployments`,
      { method: "POST", body: form },
    );
  }

  /** Poll until the deployment's `deploy` stage succeeds (or fails/times out). */
  private async waitUntilLive(
    project: string,
    deploymentId: string,
    log: (line: string) => void,
  ): Promise<void> {
    const deadline = Date.now() + this.pollTimeoutMs;
    let lastStage = "";
    for (;;) {
      const deployment = await this.api<CfDeployment>(
        `/accounts/${this.config.accountId}/pages/projects/${project}` +
          `/deployments/${deploymentId}`,
      );
      const stage = deployment.latest_stage;
      const label = stage ? `${stage.name}:${stage.status}` : "unknown";
      if (label !== lastStage) {
        log(`Deployment stage: ${label}.`);
        lastStage = label;
      }
      if (stage?.name === "deploy" && stage.status === "success") return;
      if (stage?.status === "failure" || stage?.status === "canceled") {
        throw new DeployError(
          `Cloudflare Pages deployment ${deploymentId} ended in ` +
            `${stage.name}:${stage.status}.`,
          this.name,
        );
      }
      if (Date.now() >= deadline) {
        throw new DeployError(
          `Timed out waiting for deployment ${deploymentId} to go live ` +
            `(last stage: ${label}).`,
          this.name,
        );
      }
      await this.sleep(this.pollIntervalMs);
    }
  }

  /**
   * Call the Cloudflare v4 API and unwrap its `{ success, errors, result }`
   * envelope. Uses the account API token unless the caller set its own
   * `Authorization` header (the asset endpoints use the upload JWT).
   * With `allow404`, a 404 resolves to `undefined` instead of throwing
   * (project-existence probe).
   */
  private async api<T>(
    path: string,
    init: RequestInit = {},
    opts: { allow404?: boolean } = {},
  ): Promise<T> {
    const headers = new Headers(init.headers);
    if (!headers.has("Authorization")) {
      headers.set("Authorization", `Bearer ${this.config.apiToken}`);
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${API_BASE}${path}`, {
        ...init,
        headers,
      });
    } catch (err) {
      throw new DeployError(
        `Cloudflare API request failed: ${(err as Error).message}`,
        this.name,
      );
    }

    if (opts.allow404 && response.status === 404) {
      return undefined as T;
    }

    let envelope: CfEnvelope<T> | undefined;
    try {
      envelope = (await response.json()) as CfEnvelope<T>;
    } catch {
      // Non-JSON body (e.g. an HTML gateway error page); fall through.
    }

    if (!response.ok || !envelope?.success) {
      const detail = envelope?.errors
        ?.map((e) => `${e.code}: ${e.message}`)
        .join("; ");
      throw new DeployError(
        `Cloudflare API ${init.method ?? "GET"} ${path} failed ` +
          `(HTTP ${response.status})${detail ? `: ${detail}` : "."}`,
        this.name,
      );
    }
    return envelope.result;
  }
}

/** Split entries into upload batches bounded by payload size and count. */
function batchBySize(entries: UploadEntry[]): UploadEntry[][] {
  const batches: UploadEntry[][] = [];
  let current: UploadEntry[] = [];
  let currentBytes = 0;
  for (const entry of entries) {
    if (
      current.length > 0 &&
      (currentBytes + entry.base64.length > MAX_BATCH_BYTES ||
        current.length >= MAX_BATCH_FILES)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(entry);
    currentBytes += entry.base64.length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}
