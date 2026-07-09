import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migratedDatabase, makeRun } from "../../storage/helpers.js";
import { FakeProvider, longRunningExec } from "./fake-provider.js";
import { buildAgentTemplates } from "../../../src/config/agent-templates.js";
import { createArtifactStore } from "../../../src/storage/artifact-store.js";
import {
  insertRun,
  getRunById,
  setRuntimeRef,
} from "../../../src/storage/repositories/run-repository.js";
import { listAuditLogs } from "../../../src/core/audit/audit-service.js";
import type { ExecutorDeps } from "../../../src/core/runs/executor.js";
import { Worker, recoverInFlightRuns } from "../../../src/core/runs/worker.js";
import { transition } from "../../../src/core/runs/state-machine.js";
import { ProviderRegistry } from "../../../src/adapters/runtime/registry.js";
import type { Handle } from "../../../src/storage/db.js";
import type { NewRun } from "../../../src/storage/schema.js";

let handle: Handle | undefined;
let worker: Worker | undefined;

afterEach(async () => {
  await worker?.stop();
  worker = undefined;
  handle?.close();
  handle = undefined;
});

async function setup(provider: FakeProvider): Promise<{
  db: Handle["db"];
  deps: ExecutorDeps;
  registry: ProviderRegistry;
}> {
  const h = migratedDatabase();
  handle = h;
  const dataDir = await mkdtemp(join(tmpdir(), "worker-test-"));
  const registry = new ProviderRegistry();
  registry.register(provider);
  const deps: ExecutorDeps = {
    db: h.db,
    artifactStore: createArtifactStore(dataDir),
    templates: buildAgentTemplates(),
    stubAgentSource: "// stub",
    redactionMinLength: 6,
    secretsEnv: {},
  };
  return { db: h.db, deps, registry };
}

function seed(db: Handle["db"], overrides: Partial<NewRun> = {}) {
  return insertRun(db, makeRun({ provider: "fake", ...overrides }));
}

/** Poll until `predicate` holds or the timeout elapses. */
async function waitFor(
  predicate: () => boolean,
  timeoutMs = 1000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("Worker: pickup", () => {
  it("picks up a queued run and drives it to a terminal state", async () => {
    const provider = new FakeProvider();
    const { db, deps, registry } = await setup(provider);
    const run = seed(db);

    worker = new Worker(db, registry, deps, { pollIntervalMs: 10 });
    worker.start();
    worker.nudge();

    await waitFor(() => getRunById(db, run.id)?.status === "succeeded");
    // Destroy runs in the executor's finally, after artifact collection, so it
    // trails the status flip — wait for it rather than assuming synchrony.
    await waitFor(() => provider.destroyCalls === 1);
  });

  it("does not pick up the same run twice", async () => {
    const provider = new FakeProvider({ onExec: longRunningExec() });
    const { db, deps, registry } = await setup(provider);
    const run = seed(db);

    worker = new Worker(db, registry, deps, { pollIntervalMs: 5 });
    worker.start();
    worker.nudge();

    await waitFor(() => getRunById(db, run.id)?.status === "running");
    // Several poll cycles pass while it runs; create must only fire once.
    await new Promise((r) => setTimeout(r, 40));
    expect(provider.createCalls).toBe(1);
  });

  it("fails a run whose provider is not registered", async () => {
    const provider = new FakeProvider();
    const { db, deps, registry } = await setup(provider);
    const run = seed(db, { provider: "ghost" });

    worker = new Worker(db, registry, deps, { pollIntervalMs: 10 });
    worker.start();
    worker.nudge();

    await waitFor(() => getRunById(db, run.id)?.status === "failed");
    expect(getRunById(db, run.id)?.errorCode).toBe("PROVIDER_NOT_CONFIGURED");
  });
});

describe("Worker: timeout poller", () => {
  it("transitions an overdue run to timed_out and aborts it", async () => {
    const provider = new FakeProvider({ onExec: longRunningExec() });
    const { db, deps, registry } = await setup(provider);
    // Deadline already in the past is set by the executor on provisioning;
    // use a 0s timeout so the first poll after running finds it overdue.
    const run = seed(db, { timeoutSeconds: 0 });

    worker = new Worker(db, registry, deps, { pollIntervalMs: 10 });
    worker.start();
    worker.nudge();

    await waitFor(() => getRunById(db, run.id)?.status === "timed_out");
    expect(getRunById(db, run.id)?.errorCode).toBe("TIMED_OUT");
    // Cleanup ran after the abort unblocked exec.
    await waitFor(() => provider.destroyCalls === 1);
  });
});

describe("Worker: cancellation", () => {
  it("aborts an in-flight run when cancel is signalled", async () => {
    const provider = new FakeProvider({ onExec: longRunningExec() });
    const { db, deps, registry } = await setup(provider);
    const run = seed(db);

    worker = new Worker(db, registry, deps, { pollIntervalMs: 10 });
    worker.start();
    worker.nudge();
    await waitFor(() => getRunById(db, run.id)?.status === "running");

    // Simulate RunService.cancel: CAS to cancelled, then signal the worker.
    transition(db, run.id, "running", "cancelled", { finishedAt: new Date() });
    worker.cancel(run.id);

    await waitFor(() => provider.destroyCalls === 1);
    expect(getRunById(db, run.id)?.status).toBe("cancelled");
  });
});

describe("Worker: cleanup isolation", () => {
  it("cleanup of a finished run does not touch the runtime of a running run (§8)", async () => {
    // The agent blocks when its prompt says so; other runs complete instantly.
    const provider = new FakeProvider({
      onExec: (call, { opts }) => {
        if (call.command[0] === "git" || !call.command.includes("block")) {
          return { exitCode: 0 };
        }
        return new Promise((resolve) => {
          opts.signal?.addEventListener(
            "abort",
            () => resolve({ exitCode: 143 }),
            {
              once: true,
            },
          );
        });
      },
    });
    const { db, deps, registry } = await setup(provider);
    const blocked = seed(db, { prompt: "block" });
    const quick = seed(db, { prompt: "finish fast" });

    worker = new Worker(db, registry, deps, { pollIntervalMs: 10 });
    worker.start();
    worker.nudge();

    await waitFor(() => getRunById(db, quick.id)?.status === "succeeded");
    await waitFor(() => getRunById(db, blocked.id)?.status === "running");
    // Destroy trails the status flip (collection runs first); wait for it.
    await waitFor(() => provider.destroyCalls === 1);

    // Only the finished run's runtime was destroyed; the running one is intact.
    expect(provider.destroyedIds).toEqual([quick.id]);
    expect(getRunById(db, blocked.id)?.status).toBe("running");
  });
});

describe("recoverInFlightRuns", () => {
  it("marks non-terminal runs failed and destroys recorded runtimes", async () => {
    const provider = new FakeProvider();
    const { db, registry } = await setup(provider);
    const queued = seed(db, { status: "queued" });
    const running = seed(db, { status: "running" });
    setRuntimeRef(db, running.id, {
      id: running.id,
      raw: { workspacePath: "/x" },
    });
    const done = seed(db, { status: "succeeded" });

    await recoverInFlightRuns(db, registry);

    expect(getRunById(db, queued.id)?.status).toBe("failed");
    expect(getRunById(db, queued.id)?.errorCode).toBe("ORCHESTRATOR_RESTARTED");
    // Recovery settles collection: no executor survives to collect, so the
    // (empty) artifact list is final and clients stop polling.
    expect(getRunById(db, queued.id)?.artifactsCollectedAt).toBeTruthy();
    expect(getRunById(db, running.id)?.status).toBe("failed");
    // Terminal runs are untouched.
    expect(getRunById(db, done.id)?.status).toBe("succeeded");
    // The run with a recorded handle was destroyed + audited.
    expect(provider.destroyCalls).toBe(1);
    const audits = listAuditLogs(db, running.ownerId, { limit: 50 }).map(
      (a) => a.action,
    );
    expect(audits).toContain("runtime.destroyed");
  });

  it("times out a recovered run whose deadline passed during downtime", async () => {
    const provider = new FakeProvider();
    const { db, registry } = await setup(provider);
    const overdue = seed(db, {
      status: "running",
      deadlineAt: new Date(Date.now() - 1000),
    });
    const withinDeadline = seed(db, {
      status: "running",
      deadlineAt: new Date(Date.now() + 60_000),
    });

    await recoverInFlightRuns(db, registry);

    expect(getRunById(db, overdue.id)?.status).toBe("timed_out");
    expect(getRunById(db, overdue.id)?.errorCode).toBe("TIMED_OUT");
    expect(getRunById(db, withinDeadline.id)?.status).toBe("failed");
    expect(getRunById(db, withinDeadline.id)?.errorCode).toBe(
      "ORCHESTRATOR_RESTARTED",
    );
  });

  it("destroys a runtime still recorded on a terminal run and clears the ref", async () => {
    const provider = new FakeProvider();
    const { db, registry } = await setup(provider);
    // A restart in the window between the terminal transition and the
    // executor's finally leaves a succeeded run with a recorded runtime.
    const done = seed(db, { status: "succeeded" });
    setRuntimeRef(db, done.id, { id: done.id, raw: { workspacePath: "/x" } });

    await recoverInFlightRuns(db, registry);

    expect(getRunById(db, done.id)?.status).toBe("succeeded");
    expect(provider.destroyedIds).toEqual([done.id]);
    expect(getRunById(db, done.id)?.runtimeRefJson).toBeNull();
  });

  it("keeps the ref when destroy fails so the next boot retries", async () => {
    const provider = new FakeProvider();
    provider.destroy = () => Promise.reject(new Error("provider down"));
    const { db, registry } = await setup(provider);
    const done = seed(db, { status: "succeeded" });
    setRuntimeRef(db, done.id, { id: done.id, raw: { workspacePath: "/x" } });

    await recoverInFlightRuns(db, registry);

    expect(getRunById(db, done.id)?.runtimeRefJson).not.toBeNull();
    const audits = listAuditLogs(db, done.ownerId, { limit: 50 });
    const destroyed = audits.find((a) => a.action === "runtime.destroyed");
    expect(destroyed?.outcome).toBe("failure");
  });

  it("does not destroy runtimes for runs without a recorded handle", async () => {
    const provider = new FakeProvider();
    const { db, registry } = await setup(provider);
    seed(db, { status: "provisioning" });

    await recoverInFlightRuns(db, registry);
    expect(provider.destroyCalls).toBe(0);
  });
});
