import { afterEach, describe, expect, it } from "vitest";
import { migratedDatabase } from "../../storage/helpers.js";
import { makeRun } from "../../storage/helpers.js";
import {
  FakeProvider,
  longRunningExec,
  type FakeProviderOptions,
} from "./fake-provider.js";
import {
  buildAgentTemplates,
  STUB_AGENT_PATH,
} from "../../../src/config/agent-templates.js";
import { createArtifactStore } from "../../../src/storage/artifact-store.js";
import {
  insertRun,
  getRunById,
} from "../../../src/storage/repositories/run-repository.js";
import { queryLogs } from "../../../src/storage/repositories/run-log-repository.js";
import { listArtifactsForRun } from "../../../src/storage/repositories/artifact-repository.js";
import { listAuditLogs } from "../../../src/core/audit/audit-service.js";
import {
  executeRun,
  type ExecutorDeps,
} from "../../../src/core/runs/executor.js";
import { transition } from "../../../src/core/runs/state-machine.js";
import type { Handle } from "../../../src/storage/db.js";
import type { ExecResult } from "../../../src/adapters/runtime/provider.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NewRun } from "../../../src/storage/schema.js";

let handle: Handle | undefined;

afterEach(() => {
  handle?.close();
  handle = undefined;
});

async function deps(
  overrides: Partial<ExecutorDeps> = {},
): Promise<ExecutorDeps> {
  const h = migratedDatabase();
  handle = h;
  const dataDir = await mkdtemp(join(tmpdir(), "executor-test-"));
  return {
    db: h.db,
    artifactStore: createArtifactStore(dataDir),
    templates: buildAgentTemplates(),
    stubAgentSource: "// stub",
    redactionMinLength: 6,
    secretsEnv: {},
    // Skip the real clone-retry backoff so tests stay instant.
    sleep: () => Promise.resolve(),
    ...overrides,
  };
}

function seedQueued(d: ExecutorDeps, overrides: Partial<NewRun> = {}) {
  return insertRun(d.db, makeRun({ status: "queued", ...overrides }));
}

function logText(d: ExecutorDeps, runId: string): string {
  return queryLogs(d.db, runId, { limit: 1000 })
    .map((l) => l.content)
    .join("\n");
}

describe("executor: happy path", () => {
  it("drives queued → provisioning → running → succeeded and cleans up", async () => {
    const provider = new FakeProvider({
      onExec: (call, { files }) => {
        // The agent (non-git) writes an artifact.
        if (call.command[0] !== "git")
          files.set("output/index.html", Buffer.from("<h1>hi</h1>"));
        return { exitCode: 0 };
      },
    });
    const d = await deps();
    const run = seedQueued(d);

    await executeRun(d, provider, run, new AbortController().signal);

    const final = getRunById(d.db, run.id);
    expect(final?.status).toBe("succeeded");
    expect(final?.startedAt).toBeTruthy();
    expect(final?.finishedAt).toBeTruthy();
    expect(final?.deadlineAt).toBeTruthy();
    // Collection settled: the artifact list is final (clients stop polling).
    expect(final?.artifactsCollectedAt).toBeTruthy();
    expect(provider.destroyCalls).toBe(1);
    // The recorded handle is cleared once destroy succeeds, so crash recovery
    // can treat any surviving ref as a leaked runtime.
    expect(final?.runtimeRefJson).toBeNull();

    const artifacts = listArtifactsForRun(d.db, run.id);
    expect(artifacts.map((a) => a.path)).toContain("output/index.html");

    const audits = listAuditLogs(d.db, run.ownerId, { limit: 10 }).map(
      (a) => a.action,
    );
    expect(audits).toContain("agent.started");
    expect(audits).toContain("runtime.destroyed");
  });

  it("injects the stub agent and clones the source before running", async () => {
    const provider = new FakeProvider();
    const d = await deps();
    const run = seedQueued(d);
    await executeRun(d, provider, run, new AbortController().signal);

    expect(provider.files.has(STUB_AGENT_PATH)).toBe(true);
    expect(provider.execCalls[0]?.command[0]).toBe("git");
  });

  it("tags the agent's stdout as the `agent` stream, clone stdout as `stdout`", async () => {
    const provider = new FakeProvider({
      onExec: (call, { opts }) => {
        opts.onOutput?.({
          stream: "stdout",
          data: call.command[0] === "git" ? "clone output" : "agent answer",
        });
        return { exitCode: 0 } satisfies ExecResult;
      },
    });
    const d = await deps();
    const run = seedQueued(d);
    await executeRun(d, provider, run, new AbortController().signal);

    const logs = queryLogs(d.db, run.id, { limit: 1000 });
    expect(logs.find((l) => l.content === "agent answer")?.stream).toBe(
      "agent",
    );
    expect(logs.find((l) => l.content === "clone output")?.stream).toBe(
      "stdout",
    );
  });

  it("keeps the injected stub out of the collected artifacts", async () => {
    const provider = new FakeProvider({
      onExec: (call, { files }) => {
        if (call.command[0] !== "git")
          files.set("index.html", Buffer.from("<h1>hi</h1>"));
        return { exitCode: 0 };
      },
    });
    const d = await deps();
    const run = seedQueued(d);
    await executeRun(d, provider, run, new AbortController().signal);

    // The stub lives under AGENT_TOOLING_DIR, so default-scope collection
    // must sweep the agent's output but never the injected script.
    const paths = listArtifactsForRun(d.db, run.id).map((a) => a.path);
    expect(paths).toContain("index.html");
    expect(paths).not.toContain(STUB_AGENT_PATH);
    expect(paths).not.toContain("stub-agent.mjs");
  });

  it("does not inject the stub into a non-stub agent's workspace", async () => {
    const provider = new FakeProvider();
    const d = await deps();
    const run = seedQueued(d, { agentType: "claude-code" });
    await executeRun(d, provider, run, new AbortController().signal);

    expect(getRunById(d.db, run.id)?.status).toBe("succeeded");
    expect(provider.files.has(STUB_AGENT_PATH)).toBe(false);
  });
});

describe("executor: failure paths", () => {
  it("marks the run failed on a non-zero agent exit", async () => {
    const provider = new FakeProvider({
      onExec: (call) => ({ exitCode: call.command[0] === "git" ? 0 : 2 }),
    });
    const d = await deps();
    const run = seedQueued(d);
    await executeRun(d, provider, run, new AbortController().signal);

    const final = getRunById(d.db, run.id);
    expect(final?.status).toBe("failed");
    expect(final?.errorCode).toBe("AGENT_FAILED");
    expect(provider.destroyCalls).toBe(1);
    // Collection settles on failed runs too.
    expect(final?.artifactsCollectedAt).toBeTruthy();
  });

  it("stamps artifactsCollectedAt even when collection itself fails", async () => {
    const provider = new FakeProvider();
    provider.listFiles = () => Promise.reject(new Error("workspace gone"));
    const d = await deps();
    const run = seedQueued(d);
    await executeRun(d, provider, run, new AbortController().signal);

    const final = getRunById(d.db, run.id);
    expect(final?.status).toBe("succeeded");
    // Best-effort: the failure is logged, the (empty) list is still final.
    expect(final?.artifactsCollectedAt).toBeTruthy();
    expect(logText(d, run.id)).toContain("Artifact collection failed");
  });

  it("fails the run when git clone keeps failing, still cleaning up", async () => {
    let cloneAttempts = 0;
    const provider = new FakeProvider({
      onExec: (call) => {
        if (call.command[0] === "git" && call.command[1] === "clone") {
          cloneAttempts++;
          return { exitCode: 1 };
        }
        return { exitCode: 0 };
      },
    });
    const d = await deps();
    const run = seedQueued(d);
    await executeRun(d, provider, run, new AbortController().signal);

    const final = getRunById(d.db, run.id);
    expect(final?.status).toBe("failed");
    expect(final?.errorCode).toBe("CLONE_FAILED");
    // Transient-failure retries are exhausted before the run fails.
    expect(cloneAttempts).toBe(3);
    expect(provider.destroyCalls).toBe(1);
  });

  it("retries a transiently failing clone and succeeds", async () => {
    let cloneAttempts = 0;
    const provider = new FakeProvider({
      onExec: (call) => {
        if (call.command[0] === "git" && call.command[1] === "clone") {
          cloneAttempts++;
          // First attempt flakes (network blip), second lands.
          return { exitCode: cloneAttempts === 1 ? 128 : 0 };
        }
        return { exitCode: 0 };
      },
    });
    const d = await deps();
    const run = seedQueued(d);
    await executeRun(d, provider, run, new AbortController().signal);

    expect(getRunById(d.db, run.id)?.status).toBe("succeeded");
    expect(cloneAttempts).toBe(2);
    expect(logText(d, run.id)).toContain("retrying (attempt 2/3)");
  });

  it("aborts before provisioning if the run was already cancelled (lost CAS)", async () => {
    const provider = new FakeProvider();
    const d = await deps();
    const run = seedQueued(d);
    // Someone cancels before the executor runs.
    transition(d.db, run.id, "queued", "cancelled", { finishedAt: new Date() });

    await executeRun(d, provider, run, new AbortController().signal);

    expect(getRunById(d.db, run.id)?.status).toBe("cancelled");
    expect(provider.createCalls).toBe(0);
    expect(provider.destroyCalls).toBe(0);
  });
});

describe("executor: cancellation", () => {
  it("cleans up when the signal aborts mid-exec", async () => {
    const provider = new FakeProvider({ onExec: longRunningExec() });
    const d = await deps();
    const run = seedQueued(d);
    const controller = new AbortController();

    const promise = executeRun(d, provider, run, controller.signal);
    // Let it reach the agent exec, then simulate a cancel: CAS + abort.
    await new Promise((r) => setTimeout(r, 20));
    transition(d.db, run.id, "running", "cancelled", {
      finishedAt: new Date(),
    });
    controller.abort();
    await promise;

    const final = getRunById(d.db, run.id);
    expect(final?.status).toBe("cancelled");
    // Cleanup still ran despite the cancel.
    expect(provider.destroyCalls).toBe(1);
  });
});

describe("executor: secret redaction", () => {
  it("redacts resolved secret values from logs", async () => {
    const secret = "super-secret-token-value";
    const provider = new FakeProvider({
      onExec: (call, { opts }) => {
        if (call.command[0] !== "git") {
          opts.onOutput?.({ stream: "stdout", data: `using ${secret}` });
        }
        return { exitCode: 0 } satisfies ExecResult;
      },
    });
    const d = await deps({ secretsEnv: { API_KEY: secret } });
    const run = seedQueued(d, { secretRefsJson: ["API_KEY"] });

    await executeRun(d, provider, run, new AbortController().signal);

    const logs = logText(d, run.id);
    expect(logs).not.toContain(secret);
    expect(logs).toContain("[REDACTED]");
  });

  it("fails the run when a referenced secret is missing", async () => {
    const provider = new FakeProvider();
    const d = await deps({ secretsEnv: {} });
    const run = seedQueued(d, { secretRefsJson: ["MISSING_KEY"] });

    await executeRun(d, provider, run, new AbortController().signal);

    const final = getRunById(d.db, run.id);
    expect(final?.status).toBe("failed");
    expect(final?.errorCode).toBe("SECRET_NOT_FOUND");
  });
});

describe("executor: whole-workspace artifacts", () => {
  /**
   * A FakeProvider that scripts the git plumbing the executor drives for the
   * changes.patch artifact: `git rev-parse HEAD` (base sha) and `git diff <sha>`
   * (patch body). The agent step seeds the given workspace files.
   */
  function gitAwareProvider(
    files: Record<string, string>,
    diffBody: string,
    baseSha = "abc123",
    options: Omit<FakeProviderOptions, "onExec"> = {},
  ): FakeProvider {
    return new FakeProvider({
      ...options,
      onExec: (call, { files: fs, opts }) => {
        if (call.command[0] === "git" && call.command[1] === "rev-parse") {
          opts.onOutput?.({ stream: "stdout", data: `${baseSha}\n` });
          return { exitCode: 0 } satisfies ExecResult;
        }
        // The changes.patch plumbing (`git add -N && git diff`) arrives as a
        // single buffered `sh -c` script.
        if (call.command[0] === "sh" && call.command[2]?.includes("git diff")) {
          opts.onOutput?.({ stream: "stdout", data: diffBody });
          return { exitCode: 0 } satisfies ExecResult;
        }
        for (const [path, content] of Object.entries(files)) {
          fs.set(path, Buffer.from(content));
        }
        return { exitCode: 0 } satisfies ExecResult;
      },
    });
  }

  it("collects the whole workspace and adds a changes.patch by default", async () => {
    const diff = "diff --git a/src/app.ts b/src/app.ts\n+added line\n";
    const provider = gitAwareProvider(
      { "src/app.ts": "export const x = 1;", "README.md": "# repo" },
      diff,
    );
    const d = await deps();
    const run = seedQueued(d, { agentType: "claude-code" });

    await executeRun(d, provider, run, new AbortController().signal);

    expect(getRunById(d.db, run.id)?.status).toBe("succeeded");
    expect(getRunById(d.db, run.id)?.baseSha).toBe("abc123");

    const paths = listArtifactsForRun(d.db, run.id).map((a) => a.path);
    expect(paths).toContain("changes.patch");
    expect(paths).toContain("src/app.ts");
    expect(paths).toContain("README.md");

    // The collect log line carries per-step timings, so a slow collection is
    // diagnosable from the run's own logs.
    expect(logText(d, run.id)).toMatch(
      /Collected 3 artifact\(s\) in \d+\.\d+s \(patch \d+\.\d+s, walk \d+\.\d+s, store \d+\.\d+s\)\./,
    );
  });

  it("builds changes.patch with the workspace-filter exclusions as pathspecs", async () => {
    const provider = gitAwareProvider({ "src/app.ts": "x" }, "diff body\n");
    const d = await deps();
    const run = seedQueued(d, { agentType: "claude-code" });

    await executeRun(d, provider, run, new AbortController().signal);

    // Both the intent-to-add pass and the diff itself must carry the exclude
    // pathspecs, or tooling installed by setup commands (or the agent's own
    // npm install) lands in the patch when the repo has no .gitignore. Both
    // run inside one buffered `sh -c` script.
    const script = provider.execCalls.find(
      (c) => c.command[0] === "sh" && c.command[2]?.includes("git diff"),
    )?.command[2];
    const [gitAdd, gitDiff] = (script ?? "").split("&&");
    expect(gitAdd).toContain("git add -A -N");
    for (const half of [gitAdd, gitDiff]) {
      expect(half).toContain("':(glob,exclude)**/node_modules/**'");
      expect(half).toContain("':(glob,exclude)**/.agent-runner/**'");
      expect(half).toContain("':(glob,exclude)**/.env'");
    }
  });

  it("keeps secret files and VCS/dependency trees out of artifacts", async () => {
    const provider = gitAwareProvider(
      {
        "src/app.ts": "export const x = 1;",
        ".env": "API_KEY=super-secret",
        "deploy.pem": "-----BEGIN KEY-----",
        ".git/config": "[core]",
        "node_modules/left-pad/index.js": "module.exports = 1;",
      },
      "diff --git a/src/app.ts b/src/app.ts\n",
    );
    const d = await deps();
    const run = seedQueued(d, { agentType: "claude-code" });

    await executeRun(d, provider, run, new AbortController().signal);

    const paths = listArtifactsForRun(d.db, run.id).map((a) => a.path);
    expect(paths).toContain("src/app.ts");
    expect(paths).not.toContain(".env");
    expect(paths).not.toContain("deploy.pem");
    expect(paths).not.toContain(".git/config");
    expect(paths).not.toContain("node_modules/left-pad/index.js");
  });

  it("honours explicit artifactPaths without filtering or a patch", async () => {
    const provider = gitAwareProvider(
      { "output/site.html": "<h1>hi</h1>", ".env": "API_KEY=secret" },
      "some diff",
    );
    const d = await deps();
    // Explicit paths: trust them verbatim, no whole-workspace default.
    const run = seedQueued(d, {
      agentType: "claude-code",
      artifactPathsJson: ["output"],
    });

    await executeRun(d, provider, run, new AbortController().signal);

    const paths = listArtifactsForRun(d.db, run.id).map((a) => a.path);
    expect(paths).toContain("output/site.html");
    // Not the whole workspace, and no synthetic patch in explicit mode.
    expect(paths).not.toContain("changes.patch");
    expect(paths).not.toContain(".env");
  });

  it("collects via the provider's bulk tar capability when available", async () => {
    const provider = gitAwareProvider(
      {
        "src/app.ts": "export const x = 1;",
        ".env": "API_KEY=super-secret",
        "node_modules/left-pad/index.js": "module.exports = 1;",
      },
      "diff --git a/src/app.ts b/src/app.ts\n+x\n",
      "abc123",
      { archive: true },
    );
    const d = await deps();
    const run = seedQueued(d, { agentType: "claude-code" });

    await executeRun(d, provider, run, new AbortController().signal);

    // One archive, zero per-file downloads/walks — and the same filtered set.
    expect(provider.archiveCalls).toBe(1);
    const paths = listArtifactsForRun(d.db, run.id).map((a) => a.path);
    expect(paths).toContain("changes.patch");
    expect(paths).toContain("src/app.ts");
    expect(paths).not.toContain(".env");
    expect(paths).not.toContain("node_modules/left-pad/index.js");
  });

  it("falls back to the per-file walk when the bulk download fails", async () => {
    const provider = gitAwareProvider(
      { "src/app.ts": "export const x = 1;" },
      "diff --git a/src/app.ts b/src/app.ts\n+x\n",
      "abc123",
      { archive: "fail" },
    );
    const d = await deps();
    const run = seedQueued(d, { agentType: "claude-code" });

    await executeRun(d, provider, run, new AbortController().signal);

    expect(provider.archiveCalls).toBe(1);
    const paths = listArtifactsForRun(d.db, run.id).map((a) => a.path);
    expect(paths).toContain("src/app.ts");
    expect(logText(d, run.id)).toContain("Bulk artifact download failed");
  });
});
