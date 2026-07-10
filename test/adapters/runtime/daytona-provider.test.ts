import { Buffer } from "node:buffer";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * DaytonaProvider behaviour (docs/design/adapter-interfaces.md §2.2) against a
 * mocked `@daytona/sdk`, so the suite stays credential-free (§8, "the provider
 * adapter can be swapped or mocked"). Live verification against a real
 * sandbox happens out-of-band with `DAYTONA_API_KEY` set.
 */

interface FakeSessionCommand {
  command: string;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
}

const fake = vi.hoisted(() => {
  const state = {
    sandboxIds: new Set<string>(),
    createParams: [] as unknown[],
    createOptions: [] as unknown[],
    labelsById: new Map<string, Record<string, string>>(),
    /** When set, the next create registers the sandbox (the request landed)
     *  but rejects with this error — the SDK-gave-up-waiting case. */
    createError: undefined as Error | undefined,
    sessions: new Map<string, Map<string, FakeSessionCommand>>(),
    nextExec: {
      exitCode: 0 as number | undefined,
      stdout: "",
      stderr: "",
    },
    /** Hook run while the log stream is "open" (before it resolves). */
    whileStreaming: undefined as (() => void) | undefined,
    files: new Map<string, { name: string; isDir: boolean }[]>(),
    downloads: new Map<string, Buffer>(),
    uploads: [] as { dest: string; content: Buffer }[],
    listCalls: 0,
    deletedSessions: [] as string[],
    /** Command lines handed to executeSessionCommand, in order. */
    executedCommands: [] as string[],
    /** Command lines handed to the one-shot executeCommand, in order. */
    oneShotCommands: [] as string[],
    createdFolders: [] as { path: string; mode: string }[],
  };
  return state;
});

vi.mock("@daytona/sdk", () => {
  class DaytonaError extends Error {}
  class DaytonaNotFoundError extends DaytonaError {}

  class FakeProcess {
    executeCommand(
      command: string,
    ): Promise<{ exitCode: number; result: string }> {
      fake.oneShotCommands.push(command);
      // The real toolbox reports one combined output stream.
      return Promise.resolve({
        exitCode: fake.nextExec.exitCode ?? 0,
        result: fake.nextExec.stdout + fake.nextExec.stderr,
      });
    }
    createSession(sessionId: string): Promise<void> {
      fake.sessions.set(sessionId, new Map());
      return Promise.resolve();
    }
    executeSessionCommand(
      sessionId: string,
      req: { command: string },
    ): Promise<{ cmdId: string }> {
      const session = fake.sessions.get(sessionId);
      if (!session) return Promise.reject(new DaytonaNotFoundError("session"));
      const cmdId = `cmd-${session.size + 1}`;
      fake.executedCommands.push(req.command);
      session.set(cmdId, { command: req.command, ...fake.nextExec });
      return Promise.resolve({ cmdId });
    }
    getSessionCommandLogs(
      sessionId: string,
      cmdId: string,
      onStdout: (chunk: string) => void,
      onStderr: (chunk: string) => void,
    ): Promise<void> {
      const cmd = fake.sessions.get(sessionId)?.get(cmdId);
      if (!cmd) return Promise.reject(new DaytonaNotFoundError("command"));
      if (cmd.stdout) onStdout(cmd.stdout);
      if (cmd.stderr) onStderr(cmd.stderr);
      fake.whileStreaming?.();
      if (!fake.sessions.has(sessionId)) {
        // Session deleted mid-stream (cancellation): the stream errors out.
        return Promise.reject(new DaytonaNotFoundError("session"));
      }
      return Promise.resolve();
    }
    getSessionCommand(
      sessionId: string,
      cmdId: string,
    ): Promise<{ id: string; command: string; exitCode?: number }> {
      const cmd = fake.sessions.get(sessionId)?.get(cmdId);
      if (!cmd) return Promise.reject(new DaytonaNotFoundError("command"));
      return Promise.resolve({ id: cmdId, ...cmd });
    }
    deleteSession(sessionId: string): Promise<void> {
      fake.deletedSessions.push(sessionId);
      fake.sessions.delete(sessionId);
      return Promise.resolve();
    }
  }

  class FakeFileSystem {
    createFolder(path: string, mode: string): Promise<void> {
      fake.createdFolders.push({ path, mode });
      return Promise.resolve();
    }
    uploadFile(content: Buffer, dest: string): Promise<void> {
      fake.uploads.push({ dest, content });
      return Promise.resolve();
    }
    downloadFile(src: string): Promise<Buffer> {
      const bytes = fake.downloads.get(src);
      if (!bytes) return Promise.reject(new DaytonaNotFoundError(src));
      return Promise.resolve(bytes);
    }
    listFiles(path: string): Promise<{ name: string; isDir: boolean }[]> {
      const entries = fake.files.get(path);
      if (!entries) return Promise.reject(new DaytonaNotFoundError(path));
      return Promise.resolve(entries);
    }
  }

  class FakeSandbox {
    readonly process = new FakeProcess();
    readonly fs = new FakeFileSystem();
    constructor(readonly id: string) {}
    getUserHomeDir(): Promise<string | undefined> {
      return Promise.resolve("/home/daytona");
    }
    getPreviewLink(port: number): Promise<{ url: string; token: string }> {
      return Promise.resolve({
        url: `https://${port}-${this.id}.proxy.daytona.example`,
        token: "t",
      });
    }
  }

  class Daytona {
    constructor(readonly config: { apiKey: string }) {}
    create(params?: unknown, options?: unknown): Promise<FakeSandbox> {
      fake.createParams.push(params);
      fake.createOptions.push(options);
      const id = `sb-${fake.sandboxIds.size + 1}`;
      fake.sandboxIds.add(id);
      const labels = (params as { labels?: Record<string, string> })?.labels;
      if (labels) fake.labelsById.set(id, labels);
      if (fake.createError) {
        const err = fake.createError;
        fake.createError = undefined;
        return Promise.reject(err);
      }
      return Promise.resolve(new FakeSandbox(id));
    }
    get(id: string): Promise<FakeSandbox> {
      if (!fake.sandboxIds.has(id)) {
        return Promise.reject(new DaytonaNotFoundError(id));
      }
      return Promise.resolve(new FakeSandbox(id));
    }
    delete(sandbox: FakeSandbox): Promise<void> {
      if (!fake.sandboxIds.delete(sandbox.id)) {
        return Promise.reject(new DaytonaNotFoundError(sandbox.id));
      }
      return Promise.resolve();
    }
    list(query?: {
      labels?: Record<string, string>;
    }): AsyncIterableIterator<FakeSandbox> {
      fake.listCalls += 1;
      const items = [...fake.sandboxIds]
        .filter((id) => {
          const want = query?.labels;
          if (!want) return true;
          const have = fake.labelsById.get(id) ?? {};
          return Object.entries(want).every(([k, v]) => have[k] === v);
        })
        .map((id) => new FakeSandbox(id));
      return items[
        Symbol.iterator
      ]() as unknown as AsyncIterableIterator<FakeSandbox>;
    }
  }

  return { Daytona, DaytonaError, DaytonaNotFoundError };
});

import { DaytonaProvider } from "../../../src/adapters/runtime/daytona-provider.js";
import { AppError } from "../../../src/core/errors.js";
import type { RuntimeHandle } from "../../../src/adapters/runtime/provider.js";

function newProvider(image?: string): DaytonaProvider {
  return new DaytonaProvider({ apiKey: "test-key", image });
}

beforeEach(() => {
  fake.sandboxIds.clear();
  fake.createParams.length = 0;
  fake.createOptions.length = 0;
  fake.labelsById.clear();
  fake.createError = undefined;
  fake.sessions.clear();
  fake.nextExec = { exitCode: 0, stdout: "", stderr: "" };
  fake.whileStreaming = undefined;
  fake.files.clear();
  fake.downloads.clear();
  fake.uploads.length = 0;
  fake.listCalls = 0;
  fake.deletedSessions.length = 0;
  fake.executedCommands.length = 0;
  fake.oneShotCommands.length = 0;
  fake.createdFolders.length = 0;
});

/** Workspace directory the provider creates for `run_1` under the fake home. */
const WORKSPACE = "/home/daytona/agent-runner/run_1";

describe("DaytonaProvider", () => {
  it("passes a health check via an authenticated list call", async () => {
    const result = await newProvider().healthCheck();
    expect(result.ok).toBe(true);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(fake.listCalls).toBe(1);
  });

  it("creates a sandbox with a run label and the auto-stop backstop", async () => {
    const h = await newProvider().create({ runId: "run_1" });
    expect(h.id).toBe("sb-1");
    expect(fake.createParams[0]).toMatchObject({
      labels: { "agent-runner/run-id": "run_1" },
      autoStopInterval: 120,
    });
    expect(fake.createParams[0]).not.toHaveProperty("image");
    // The SDK's default 60s create-and-start budget is intermittently
    // exceeded by Daytona; the provider passes the wider allowance.
    expect(fake.createOptions[0]).toEqual({ timeout: 180 });
    // A run-private, empty workspace is provisioned for the executor's clone.
    expect(fake.createdFolders).toEqual([{ path: WORKSPACE, mode: "755" }]);
  });

  it("reclaims the labeled sandbox when create fails after landing", async () => {
    // The request landed (a sandbox exists, carrying the run label) but the
    // SDK gave up waiting — without reclaim the sandbox would leak with no
    // handle for the executor to destroy.
    fake.createError = new Error(
      "Failed to create and start sandbox within 60 seconds. Operation timed out.",
    );
    await expect(
      newProvider().create({ runId: "run_1" }),
    ).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(fake.sandboxIds.size).toBe(0);
  });

  it("passes the operator-configured image through to create", async () => {
    await newProvider("debian:12.9").create({ runId: "run_1" });
    expect(fake.createParams[0]).toMatchObject({ image: "debian:12.9" });
  });

  it("produces a plain-serializable handle that round-trips through JSON", async () => {
    const provider = newProvider();
    const h = await provider.create({ runId: "run_1" });
    const revived = JSON.parse(JSON.stringify(h)) as RuntimeHandle;
    await expect(provider.destroy(revived)).resolves.toBeUndefined();
    expect(fake.sandboxIds.has("sb-1")).toBe(false);
  });

  it("rejects a malformed handle", async () => {
    await expect(
      newProvider().destroy({ id: "x", raw: {} }),
    ).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
  });

  it("destroy is idempotent when the sandbox is already gone", async () => {
    const provider = newProvider();
    const h = await provider.create({ runId: "run_1" });
    await provider.destroy(h);
    await expect(provider.destroy(h)).resolves.toBeUndefined();
  });

  it("execs via a session, streams output, and cleans the session up", async () => {
    const provider = newProvider();
    const h = await provider.create({ runId: "run_1" });
    fake.nextExec = { exitCode: 0, stdout: "out", stderr: "err" };

    const chunks: string[] = [];
    const result = await provider.exec(h, {
      command: ["node", "-e", "it's fine"],
      cwd: "workspace",
      env: { FOO: "a b" },
      onOutput: (c) => chunks.push(`${c.stream}:${c.data}`),
    });

    expect(result.exitCode).toBe(0);
    expect(chunks).toEqual(["stdout:out", "stderr:err"]);
    // cwd, env, and argv are shell-quoted into one workspace-rooted command
    // line; stdin comes from /dev/null so stdin-aware CLIs don't wait on it.
    expect(fake.executedCommands.at(-1)).toBe(
      `cd '${WORKSPACE}/workspace' && env FOO='a b' 'node' '-e' 'it'\\''s fine' < /dev/null`,
    );
    // The per-exec session never leaks.
    expect(fake.sessions.size).toBe(0);
  });

  it("buffered exec takes the one-shot path with no session round-trips", async () => {
    const provider = newProvider();
    const h = await provider.create({ runId: "run_1" });
    fake.nextExec = { exitCode: 0, stdout: "combined ", stderr: "output" };

    const chunks: string[] = [];
    const result = await provider.exec(h, {
      command: ["git", "diff"],
      buffered: true,
      onOutput: (c) => chunks.push(`${c.stream}:${c.data}`),
    });

    expect(result.exitCode).toBe(0);
    // The toolbox's single combined output arrives as one stdout chunk.
    expect(chunks).toEqual(["stdout:combined output"]);
    expect(fake.oneShotCommands).toEqual([
      `cd '${WORKSPACE}' && 'git' 'diff' < /dev/null`,
    ]);
    // No session was created (or leaked) for the one-shot command.
    expect(fake.executedCommands).toEqual([]);
    expect(fake.deletedSessions).toEqual([]);
    expect(fake.sessions.size).toBe(0);
  });

  it("buffered exec surfaces a non-zero exit code", async () => {
    const provider = newProvider();
    const h = await provider.create({ runId: "run_1" });
    fake.nextExec = { exitCode: 4, stdout: "", stderr: "" };
    const result = await provider.exec(h, {
      command: ["false"],
      buffered: true,
    });
    expect(result.exitCode).toBe(4);
  });

  it("surfaces a non-zero exit code", async () => {
    const provider = newProvider();
    const h = await provider.create({ runId: "run_1" });
    fake.nextExec = { exitCode: 3, stdout: "", stderr: "" };
    const result = await provider.exec(h, { command: ["false"] });
    expect(result.exitCode).toBe(3);
  });

  it("rejects an empty command", async () => {
    const provider = newProvider();
    const h = await provider.create({ runId: "run_1" });
    await expect(provider.exec(h, { command: [] })).rejects.toBeInstanceOf(
      AppError,
    );
  });

  it("returns 143 without executing when the signal is already aborted", async () => {
    const provider = newProvider();
    const h = await provider.create({ runId: "run_1" });
    const controller = new AbortController();
    controller.abort();
    const result = await provider.exec(h, {
      command: ["sleep", "10"],
      signal: controller.signal,
    });
    expect(result.exitCode).toBe(143);
    expect(fake.sessions.size).toBe(0);
  });

  it("aborting mid-exec deletes the session and yields 143", async () => {
    const provider = newProvider();
    const h = await provider.create({ runId: "run_1" });
    const controller = new AbortController();
    // No exit code recorded: the command is "still running" when cancelled.
    fake.nextExec = { exitCode: undefined, stdout: "", stderr: "" };
    fake.whileStreaming = () => controller.abort();

    const result = await provider.exec(h, {
      command: ["sleep", "10"],
      signal: controller.signal,
    });

    expect(result.exitCode).toBe(143);
    expect(fake.deletedSessions.length).toBeGreaterThan(0);
    expect(fake.sessions.size).toBe(0);
  });

  it("uploads string and buffer content", async () => {
    const provider = newProvider();
    const h = await provider.create({ runId: "run_1" });
    await provider.uploadFile(h, "a.txt", "hello");
    await provider.uploadFile(h, "b.bin", Buffer.from([1, 2]));
    expect(fake.uploads.map((u) => u.dest)).toEqual([
      `${WORKSPACE}/a.txt`,
      `${WORKSPACE}/b.bin`,
    ]);
    expect(fake.uploads[0]?.content.toString("utf8")).toBe("hello");
  });

  it("refuses paths that escape the workspace", async () => {
    const provider = newProvider();
    const h = await provider.create({ runId: "run_1" });
    await expect(
      provider.uploadFile(h, "../outside.txt", "x"),
    ).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
  });

  it("downloads a file and wraps a missing one in a provider error", async () => {
    const provider = newProvider();
    const h = await provider.create({ runId: "run_1" });
    fake.downloads.set(`${WORKSPACE}/out.txt`, Buffer.from("data"));
    expect((await provider.downloadFile(h, "out.txt")).toString()).toBe("data");
    await expect(provider.downloadFile(h, "nope.txt")).rejects.toMatchObject({
      code: "PROVIDER_ERROR",
    });
  });

  it("bulk-downloads the workspace as one tar exec + one sibling-path fetch", async () => {
    const provider = newProvider();
    const h = await provider.create({ runId: "run_1" });
    const archivePath = `${WORKSPACE}.artifacts.tgz`;
    fake.downloads.set(archivePath, Buffer.from("tgz-bytes"));

    const archive = await provider.downloadWorkspaceTar(h, {
      paths: ["."],
      excludeDirs: [".git", "node_modules"],
    });

    expect(archive.toString()).toBe("tgz-bytes");
    // One composed tar command, rooted at the workspace, archiving to the
    // sibling path (outside the workspace so it cannot include itself). It
    // runs through the buffered one-shot API, not an exec session.
    expect(fake.oneShotCommands).toEqual([
      `cd '${WORKSPACE}' && 'tar' '-czf' '${archivePath}' '--ignore-failed-read' '--exclude=.git' '--exclude=node_modules' '--' '.' < /dev/null`,
    ]);
    expect(fake.executedCommands).toEqual([]);
  });

  it("bulk download surfaces a tar failure as a provider error", async () => {
    const provider = newProvider();
    const h = await provider.create({ runId: "run_1" });
    fake.nextExec = { exitCode: 2, stdout: "", stderr: "tar: fatal" };

    await expect(
      provider.downloadWorkspaceTar(h, { paths: ["."] }),
    ).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
  });

  it("lists files recursively as sorted workspace-relative paths", async () => {
    const provider = newProvider();
    const h = await provider.create({ runId: "run_1" });
    fake.files.set(`${WORKSPACE}/output`, [
      { name: "site", isDir: true },
      { name: "b.txt", isDir: false },
    ]);
    fake.files.set(`${WORKSPACE}/output/site`, [
      { name: "index.html", isDir: false },
    ]);
    await expect(provider.listFiles(h, "output")).resolves.toEqual([
      "output/b.txt",
      "output/site/index.html",
    ]);
  });

  it("treats a missing directory as no files", async () => {
    const provider = newProvider();
    const h = await provider.create({ runId: "run_1" });
    await expect(provider.listFiles(h, "missing")).resolves.toEqual([]);
  });

  it("resolves a preview URL for a port", async () => {
    const provider = newProvider();
    const h = await provider.create({ runId: "run_1" });
    await expect(provider.getPreviewUrl(h, 3000)).resolves.toBe(
      "https://3000-sb-1.proxy.daytona.example",
    );
  });
});
