import { gzipSync } from "node:zlib";
import { pack } from "tar-stream";
import type {
  ExecOptions,
  ExecResult,
  ListFilesOptions,
  RuntimeHandle,
  RuntimeProvider,
} from "../../../src/adapters/runtime/provider.js";

/**
 * A controllable in-memory RuntimeProvider for executor/worker tests. Files live
 * in a map; `exec` is driven by an injectable handler so a test can script exit
 * codes, output, long-running commands, and abort behaviour deterministically.
 */
export interface FakeExecCall {
  command: string[];
  env?: Record<string, string>;
}

export interface FakeProviderOptions {
  /** Decide each exec's behaviour. Defaults to instant exit 0. */
  onExec?: (
    call: FakeExecCall,
    ctx: { files: Map<string, Buffer>; opts: ExecOptions },
  ) => Promise<ExecResult> | ExecResult;
  /**
   * Expose the optional `downloadWorkspaceTar` capability: packs `files` into
   * a real gzipped tar (honouring paths/excludeDirs), so executor tests can
   * exercise the bulk collection path end to end. Set to "fail" to expose a
   * capability that always throws (fallback coverage).
   */
  archive?: true | "fail";
}

export class FakeProvider implements RuntimeProvider {
  readonly name: string;
  readonly files = new Map<string, Buffer>();
  readonly execCalls: FakeExecCall[] = [];
  /** Handle ids passed to destroy, in order (handle id == runId). */
  readonly destroyedIds: string[] = [];
  createCalls = 0;
  destroyCalls = 0;
  archiveCalls = 0;

  /** Present only when `options.archive` is set (optional capability). */
  downloadWorkspaceTar?: NonNullable<RuntimeProvider["downloadWorkspaceTar"]>;

  constructor(
    private readonly options: FakeProviderOptions = {},
    name = "fake",
  ) {
    this.name = name;
    if (options.archive) {
      this.downloadWorkspaceTar = (_h, opts) => this.packArchive(opts);
    }
  }

  /** Pack `files` into a gzipped tar the way an in-runtime `tar -czf` would. */
  private async packArchive(opts: {
    paths: readonly string[];
    excludeDirs?: readonly string[];
  }): Promise<Buffer> {
    this.archiveCalls++;
    if (this.options.archive === "fail") {
      throw new Error("archive unavailable");
    }
    const excluded = new Set(opts.excludeDirs ?? []);
    const included = (path: string): boolean =>
      opts.paths.some(
        (dir) =>
          dir === "." ||
          dir === "" ||
          path === dir ||
          path.startsWith(dir.endsWith("/") ? dir : `${dir}/`),
      ) && !path.split("/").some((seg) => excluded.has(seg));

    const tarball = pack();
    for (const [path, data] of [...this.files].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      // Real tar emits "./<path>" entries when archiving "."; mimic that so
      // the extractor's name normalisation is exercised.
      if (included(path)) tarball.entry({ name: `./${path}` }, data);
    }
    tarball.finalize();
    const chunks: Buffer[] = [];
    for await (const chunk of tarball) chunks.push(chunk);
    return gzipSync(Buffer.concat(chunks));
  }

  healthCheck(): Promise<{ ok: true; latencyMs: number }> {
    return Promise.resolve({ ok: true, latencyMs: 0 });
  }

  create(opts: { runId: string }): Promise<RuntimeHandle> {
    this.createCalls++;
    return Promise.resolve({
      id: opts.runId,
      raw: { workspacePath: `/fake/${opts.runId}` },
    });
  }

  start(): Promise<void> {
    return Promise.resolve();
  }

  stop(): Promise<void> {
    return Promise.resolve();
  }

  destroy(handle: RuntimeHandle): Promise<void> {
    this.destroyCalls++;
    this.destroyedIds.push(handle.id);
    return Promise.resolve();
  }

  async exec(_h: RuntimeHandle, opts: ExecOptions): Promise<ExecResult> {
    const call: FakeExecCall = { command: opts.command, env: opts.env };
    this.execCalls.push(call);
    if (this.options.onExec) {
      return this.options.onExec(call, { files: this.files, opts });
    }
    return { exitCode: 0 };
  }

  uploadFile(
    _h: RuntimeHandle,
    dest: string,
    content: Buffer | string,
  ): Promise<void> {
    this.files.set(dest, Buffer.from(content));
    return Promise.resolve();
  }

  downloadFile(_h: RuntimeHandle, src: string): Promise<Buffer> {
    const data = this.files.get(src);
    if (!data) return Promise.reject(new Error(`no such file: ${src}`));
    return Promise.resolve(data);
  }

  listFiles(
    _h: RuntimeHandle,
    dir: string,
    opts?: ListFilesOptions,
  ): Promise<string[]> {
    const excludeDirs = new Set(opts?.excludeDirs ?? []);
    // "." (or "") means the whole workspace root.
    const isRoot = dir === "." || dir === "";
    const prefix = dir.endsWith("/") ? dir : `${dir}/`;
    const underDir = (p: string): boolean =>
      isRoot || p === dir || p.startsWith(prefix);
    const pruned = (p: string): boolean =>
      p.split("/").some((seg) => excludeDirs.has(seg));
    return Promise.resolve(
      [...this.files.keys()].filter((p) => underDir(p) && !pruned(p)).sort(),
    );
  }
}

/**
 * An exec handler where `git` (clone/setup) succeeds instantly but the agent
 * command never resolves until the signal aborts, then resolves with a non-zero
 * (killed) exit code. Models a long-running agent while letting provisioning
 * complete so the run reaches `running`.
 */
export function longRunningExec(): FakeProviderOptions["onExec"] {
  return (call, { opts }) => {
    if (call.command[0] === "git") return { exitCode: 0 };
    return new Promise<ExecResult>((resolve) => {
      if (opts.signal?.aborted) return resolve({ exitCode: 143 });
      opts.signal?.addEventListener("abort", () => resolve({ exitCode: 143 }), {
        once: true,
      });
    });
  };
}
