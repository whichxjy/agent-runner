import { spawn } from "node:child_process";
import { Buffer } from "node:buffer";
import { constants as fsConstants } from "node:fs";
import {
  access,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { ProviderError } from "../../core/errors.js";
import type {
  ExecOptions,
  ExecResult,
  ListFilesOptions,
  RuntimeHandle,
  RuntimeProvider,
} from "./provider.js";

/**
 * `LocalProvider` — mandatory, credential-free runtime provider
 * (docs/design/adapter-interfaces.md §2.1).
 *
 * Backend: a subprocess in a per-run temporary workspace directory
 * (`os.tmpdir()/agent-runner/<runId>`), using the host environment minus
 * package-manager-injected `npm_config_*` variables (§3.3).
 * The workspace path is derived deterministically from `runId`, so the handle
 * round-trips through `runtime_ref_json` and crash-recovery `destroy` works
 * after a restart without any in-memory state.
 *
 * Used by the whole test suite and the demo — no credentials.
 */

const WORKSPACE_ROOT = join(tmpdir(), "agent-runner");

/**
 * Host environment minus package-manager-injected `npm_config_*` variables.
 * When the server itself runs under pnpm/npm, those wrappers inject their own
 * config as `npm_config_*` env vars; npm inside a run parses every such var as
 * config and warns on keys it doesn't know (e.g. pnpm's
 * `verify-deps-before-run`), so they must not leak into run subprocesses.
 */
function hostEnv(): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.toLowerCase().startsWith("npm_config_"),
    ),
  );
}

/** The `raw` payload of a local runtime handle (plain-serializable). */
interface LocalRuntimeRaw {
  readonly workspacePath: string;
}

function workspacePathFor(runId: string): string {
  return join(WORKSPACE_ROOT, runId);
}

function localRaw(h: RuntimeHandle): LocalRuntimeRaw {
  const raw = h.raw as Partial<LocalRuntimeRaw> | undefined;
  if (!raw || typeof raw.workspacePath !== "string") {
    throw new ProviderError("Malformed local runtime handle.", "local");
  }
  return { workspacePath: raw.workspacePath };
}

/**
 * Resolve a runtime-relative path against the workspace, refusing any path that
 * escapes it (path-traversal guard for upload/download/list).
 */
function resolveWithin(workspacePath: string, relPath: string): string {
  const base = resolve(workspacePath);
  const target = resolve(base, relPath);
  if (target !== base && !target.startsWith(base + sep)) {
    throw new ProviderError(
      `Path escapes the runtime workspace: ${relPath}`,
      "local",
    );
  }
  return target;
}

export class LocalProvider implements RuntimeProvider {
  readonly name = "local";

  async healthCheck(): Promise<{ ok: true; latencyMs: number }> {
    // Local runtime is always reachable; a real op (mkdir) proves the fs works.
    const start = performance.now();
    await mkdir(WORKSPACE_ROOT, { recursive: true });
    return { ok: true, latencyMs: Math.round(performance.now() - start) };
  }

  async create(opts: { runId: string }): Promise<RuntimeHandle> {
    const workspacePath = workspacePathFor(opts.runId);
    await mkdir(workspacePath, { recursive: true });
    const raw: LocalRuntimeRaw = { workspacePath };
    return { id: opts.runId, raw };
  }

  // The local subprocess model has nothing to start/stop between execs.
  async start(_h: RuntimeHandle): Promise<void> {}
  async stop(_h: RuntimeHandle): Promise<void> {}

  /** Kill nothing lingering (execs own their own process) and rm -rf. Idempotent. */
  async destroy(h: RuntimeHandle): Promise<void> {
    const { workspacePath } = localRaw(h);
    await rm(workspacePath, { recursive: true, force: true });
  }

  exec(h: RuntimeHandle, opts: ExecOptions): Promise<ExecResult> {
    const { workspacePath } = localRaw(h);
    const [bin, ...rest] = opts.command;
    if (!bin) {
      return Promise.reject(
        new ProviderError("exec requires a non-empty command.", "local"),
      );
    }
    const cwd = opts.cwd
      ? resolveWithin(workspacePath, opts.cwd)
      : workspacePath;

    return new Promise<ExecResult>((resolvePromise, rejectPromise) => {
      // stdin is "ignore": nothing ever writes to it, and leaving an open
      // pipe makes stdin-aware CLIs (e.g. claude-code) wait on it before
      // proceeding.
      const child = spawn(bin, rest, {
        cwd,
        env: { ...hostEnv(), ...opts.env },
        stdio: ["ignore", "pipe", "pipe"],
      });

      let settled = false;
      const onAbort = () => {
        child.kill("SIGTERM");
      };
      if (opts.signal) {
        if (opts.signal.aborted) onAbort();
        else opts.signal.addEventListener("abort", onAbort, { once: true });
      }

      child.stdout?.on("data", (buf: Buffer) => {
        opts.onOutput?.({ stream: "stdout", data: buf.toString("utf8") });
      });
      child.stderr?.on("data", (buf: Buffer) => {
        opts.onOutput?.({ stream: "stderr", data: buf.toString("utf8") });
      });

      const cleanup = () => {
        if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
      };

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(
          new ProviderError(
            `Failed to launch command "${bin}": ${err.message}`,
            "local",
          ),
        );
      });

      child.on("close", (code, signal) => {
        if (settled) return;
        settled = true;
        cleanup();
        // A killed process reports exitCode null; surface a non-zero code so the
        // executor treats an aborted run as failed rather than succeeded.
        resolvePromise({ exitCode: code ?? (signal ? 143 : 1) });
      });
    });
  }

  async uploadFile(
    h: RuntimeHandle,
    dest: string,
    content: Buffer | string,
  ): Promise<void> {
    const { workspacePath } = localRaw(h);
    const target = resolveWithin(workspacePath, dest);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }

  async downloadFile(h: RuntimeHandle, src: string): Promise<Buffer> {
    const { workspacePath } = localRaw(h);
    const target = resolveWithin(workspacePath, src);
    try {
      return await readFile(target);
    } catch (err) {
      throw new ProviderError(
        `Failed to read file "${src}": ${(err as Error).message}`,
        "local",
      );
    }
  }

  /** Recursively list files (not directories) under `dir`, as workspace-relative paths. */
  async listFiles(
    h: RuntimeHandle,
    dir: string,
    opts?: ListFilesOptions,
  ): Promise<string[]> {
    const { workspacePath } = localRaw(h);
    const root = resolveWithin(workspacePath, dir);
    const excludeDirs = new Set(opts?.excludeDirs ?? []);
    try {
      await access(root, fsConstants.F_OK);
    } catch {
      return [];
    }
    const out: string[] = [];
    const walk = async (current: string): Promise<void> => {
      const entries = await readdir(current, { withFileTypes: true });
      for (const entry of entries) {
        const abs = join(current, entry.name);
        if (entry.isDirectory()) {
          if (excludeDirs.has(entry.name)) continue;
          await walk(abs);
        } else if (entry.isFile()) {
          out.push(relative(workspacePath, abs));
        }
      }
    };
    await walk(root);
    out.sort();
    return out;
  }

  // No getPreviewUrl: the local provider does not expose live runtime ports.
}
