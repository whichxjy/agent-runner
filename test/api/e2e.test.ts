import { afterEach, describe, expect, it } from "vitest";
import {
  longRunningExec,
  type FakeProviderOptions,
} from "../core/runs/fake-provider.js";
import {
  createApiHarness,
  injectAs,
  runBody,
  waitFor,
  waitForRunStatus,
  type ApiHarness,
} from "./harness.js";
import type { FastifyInstance } from "fastify";

/**
 * End-to-end API tests for the §8 required cases (docs/requirements.md §8,
 * plan Phase 6), exercised over HTTP (`app.inject`) against the full stack:
 * routes → services → worker/executor → FakeProvider. Complements the
 * service-level tests under `test/core/` by pinning the wire contract
 * (status codes, error envelopes, response shapes).
 */

const OWNER_A = "owner-a";
const OWNER_B = "owner-b";

// Minimal wire shapes these tests read back (subset of the response schemas).
interface RunWire {
  id: string;
  status: string;
}
interface ListWire {
  total: number;
}
interface LogsWire {
  entries: { seq: number; content: string }[];
  nextAfter: number;
  runStatus: string;
}
interface ArtifactListWire {
  items: { path: string }[];
}
interface DeploymentWire {
  id: string;
  status: string;
  url: string | null;
  logs: string[];
}
interface AuditListWire {
  items: { action: string }[];
}

/** Exec script: the agent emits one log line and writes one artifact. */
function happyExec(
  logLine = "agent working",
): NonNullable<FakeProviderOptions["onExec"]> {
  return (call, { files, opts }) => {
    if (call.command[0] !== "git") {
      opts.onOutput?.({ stream: "stdout", data: logLine });
      files.set("output/index.html", Buffer.from("<h1>hi</h1>"));
    }
    return { exitCode: 0 };
  };
}

let harness: ApiHarness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

async function createRun(
  app: FastifyInstance,
  owner = OWNER_A,
  overrides: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  const res = await injectAs(app, owner, {
    method: "POST",
    url: "/runs",
    payload: runBody(overrides),
    headers,
  });
  return res;
}

describe("§8 tenancy over HTTP", () => {
  it("owner A cannot access owner B's run (404 on every sub-resource)", async () => {
    harness = await createApiHarness({ onExec: happyExec() });
    const { app } = harness;
    const run = (await createRun(app, OWNER_A)).json<RunWire>();
    await waitForRunStatus(app, OWNER_A, run.id, "succeeded");

    for (const req of [
      { method: "GET" as const, url: `/runs/${run.id}` },
      { method: "GET" as const, url: `/runs/${run.id}/logs` },
      { method: "GET" as const, url: `/runs/${run.id}/artifacts` },
      { method: "POST" as const, url: `/runs/${run.id}/cancel` },
    ]) {
      const res = await injectAs(app, OWNER_B, req);
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ error: { code: "RUN_NOT_FOUND" } });
    }
    // And the run never shows up in owner B's list.
    const list = await injectAs(app, OWNER_B, { method: "GET", url: "/runs" });
    expect(list.json<ListWire>().total).toBe(0);
  });

  it("rejects requests without X-Owner-Id with 401 MISSING_OWNER_HEADER", async () => {
    harness = await createApiHarness();
    const res = await harness.app.inject({ method: "GET", url: "/runs" });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({
      error: { code: "MISSING_OWNER_HEADER" },
    });
  });
});

describe("§8 run lifecycle over HTTP", () => {
  it("a created run can be fetched and progresses queued → terminal", async () => {
    harness = await createApiHarness({ onExec: happyExec() });
    const h = harness;
    const { app } = h;

    const created = await createRun(app, OWNER_A);
    expect(created.statusCode).toBe(202);
    const run = created.json<RunWire>();
    expect(run.status).toBe("queued");

    const fetched = await injectAs(app, OWNER_A, {
      method: "GET",
      url: `/runs/${run.id}`,
    });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.json<RunWire>().id).toBe(run.id);

    const final = await waitForRunStatus(app, OWNER_A, run.id, "succeeded");
    expect(final.startedAt).toBeTruthy();
    expect(final.finishedAt).toBeTruthy();
    // The mocked provider actually ran the pipeline (§8: swappable provider).
    // Cleanup (collect + destroy) runs after the terminal transition — wait.
    expect(h.provider.createCalls).toBe(1);
    await waitFor(() => h.provider.destroyCalls === 1);
  });

  it("logs are queryable with cursor semantics", async () => {
    harness = await createApiHarness({ onExec: happyExec("hello from agent") });
    const { app } = harness;
    const run = (await createRun(app, OWNER_A)).json<RunWire>();
    await waitForRunStatus(app, OWNER_A, run.id, "succeeded");

    const res = await injectAs(app, OWNER_A, {
      method: "GET",
      url: `/runs/${run.id}/logs`,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<LogsWire>();
    expect(body.runStatus).toBe("succeeded");
    expect(body.entries.length).toBeGreaterThan(0);
    expect(body.entries.map((e) => e.content).join("\n")).toContain(
      "hello from agent",
    );

    // Cursor: everything after the last seq is empty.
    const tail = await injectAs(app, OWNER_A, {
      method: "GET",
      url: `/runs/${run.id}/logs?after=${body.nextAfter}`,
    });
    expect(tail.json<LogsWire>().entries).toHaveLength(0);
  });

  it("artifacts are queryable and streamable", async () => {
    harness = await createApiHarness({ onExec: happyExec() });
    const { app } = harness;
    const run = (await createRun(app, OWNER_A)).json<RunWire>();
    await waitForRunStatus(app, OWNER_A, run.id, "succeeded");

    const list = await injectAs(app, OWNER_A, {
      method: "GET",
      url: `/runs/${run.id}/artifacts`,
    });
    expect(list.statusCode).toBe(200);
    const items = list.json<ArtifactListWire>().items;
    expect(items.map((a) => a.path)).toContain("output/index.html");

    const file = await injectAs(app, OWNER_A, {
      method: "GET",
      url: `/runs/${run.id}/artifacts/output/index.html`,
    });
    expect(file.statusCode).toBe(200);
    expect(file.headers["content-type"]).toBe("text/html");
    expect(file.body).toBe("<h1>hi</h1>");
  });

  it("cancelling a running run yields cancelled", async () => {
    harness = await createApiHarness({ onExec: longRunningExec() });
    const h = harness;
    const { app } = h;
    const run = (await createRun(app, OWNER_A)).json<RunWire>();
    await waitForRunStatus(app, OWNER_A, run.id, "running");

    const cancel = await injectAs(app, OWNER_A, {
      method: "POST",
      url: `/runs/${run.id}/cancel`,
    });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json<RunWire>().status).toBe("cancelled");

    await waitForRunStatus(app, OWNER_A, run.id, "cancelled");
    // The abort unblocked exec and the executor's cleanup destroyed the runtime.
    await waitFor(() => h.provider.destroyCalls === 1);
  });

  it("exceeding the timeout yields timed_out", async () => {
    harness = await createApiHarness({ onExec: longRunningExec() });
    const { app } = harness;
    const run = (
      await createRun(app, OWNER_A, { timeoutSeconds: 1 })
    ).json<RunWire>();

    const final = await waitForRunStatus(
      app,
      OWNER_A,
      run.id,
      "timed_out",
      5000,
    );
    expect(final.errorCode).toBe("TIMED_OUT");
  });

  it("duplicate idempotency key yields one run; different payload conflicts", async () => {
    harness = await createApiHarness({ onExec: happyExec() });
    const { app } = harness;
    const headers = { "idempotency-key": "key-1" };

    const first = await createRun(app, OWNER_A, {}, headers);
    expect(first.statusCode).toBe(202);
    const second = await createRun(app, OWNER_A, {}, headers);
    expect(second.statusCode).toBe(200); // replay, not a new run
    expect(second.json<RunWire>().id).toBe(first.json<RunWire>().id);

    const list = await injectAs(app, OWNER_A, { method: "GET", url: "/runs" });
    expect(list.json<ListWire>().total).toBe(1);

    const conflict = await createRun(
      app,
      OWNER_A,
      { prompt: "a different prompt" },
      headers,
    );
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({
      error: { code: "IDEMPOTENCY_KEY_CONFLICT" },
    });
  });
});

describe("§8 deployments over HTTP", () => {
  it("a deployment writes a deployment record and an audit log entry, then serves the preview", async () => {
    harness = await createApiHarness({ onExec: happyExec() });
    const h = harness;
    const { app } = h;
    const run = (await createRun(app, OWNER_A)).json<RunWire>();
    await waitForRunStatus(app, OWNER_A, run.id, "succeeded");
    // Artifact collection completes just before cleanup; wait for it so the
    // deployment reads persisted artifacts (§3.4: deploys never read the
    // live workspace).
    await waitFor(() => h.provider.destroyCalls === 1);

    // The stub agent writes under `output/`; deploy that directory.
    const created = await injectAs(app, OWNER_A, {
      method: "POST",
      url: "/deployments",
      payload: { runId: run.id, deployTarget: "local", artifactPath: "output" },
    });
    expect(created.statusCode).toBe(201);
    const deployment = created.json<DeploymentWire>();
    expect(deployment.status).toBe("pending");

    // Uniform async: poll GET /deployments/:id to a terminal state.
    let final: DeploymentWire | undefined;
    const start = Date.now();
    while (Date.now() - start < 3000) {
      const res = await injectAs(app, OWNER_A, {
        method: "GET",
        url: `/deployments/${deployment.id}`,
      });
      final = res.json<DeploymentWire>();
      if (final.status === "succeeded" || final.status === "failed") break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(final?.status).toBe("succeeded");
    const url = final?.url;
    expect(url).toContain(`/preview/${deployment.id}/`);

    // Adapter progress lines are persisted and exposed on the record.
    expect(final?.logs.length).toBeGreaterThan(0);

    // The audit trail recorded both the creation and the terminal outcome.
    const audits = await injectAs(app, OWNER_A, {
      method: "GET",
      url: "/audit-logs",
    });
    const actions = audits.json<AuditListWire>().items.map((a) => a.action);
    expect(actions).toContain("deployment.created");
    expect(actions).toContain("deployment.finished");

    // The public preview route serves the deployed artifact (no tenant header).
    if (!url) throw new Error("deployment succeeded without a url");
    const preview = await app.inject({
      method: "GET",
      url: new URL(url).pathname,
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.body).toBe("<h1>hi</h1>");
  });

  it("accepts workspacePath as an alias for artifactPath", async () => {
    harness = await createApiHarness({ onExec: happyExec() });
    const h = harness;
    const { app } = h;
    const run = (await createRun(app, OWNER_A)).json<RunWire>();
    await waitForRunStatus(app, OWNER_A, run.id, "succeeded");
    await waitFor(() => h.provider.destroyCalls === 1);

    // The whole workspace is persisted, so a workspace-relative subpath deploys
    // like an artifact subpath.
    const created = await injectAs(app, OWNER_A, {
      method: "POST",
      url: "/deployments",
      payload: {
        runId: run.id,
        deployTarget: "local",
        workspacePath: "output",
      },
    });
    expect(created.statusCode).toBe(201);
    const deployment = created.json<DeploymentWire>();
    expect(deployment.artifactPath).toBe("output");

    // Drive to a terminal state so the async deploy finishes before the
    // harness closes the DB.
    let final: DeploymentWire | undefined;
    const start = Date.now();
    while (Date.now() - start < 3000) {
      const res = await injectAs(app, OWNER_A, {
        method: "GET",
        url: `/deployments/${deployment.id}`,
      });
      final = res.json<DeploymentWire>();
      if (final.status === "succeeded" || final.status === "failed") break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(final?.status).toBe("succeeded");
  });

  it("rejects a conflicting artifactPath/workspacePath pair", async () => {
    harness = await createApiHarness({ onExec: happyExec() });
    const { app } = harness;
    const run = (await createRun(app, OWNER_A)).json<RunWire>();
    await waitForRunStatus(app, OWNER_A, run.id, "succeeded");

    const res = await injectAs(app, OWNER_A, {
      method: "POST",
      url: "/deployments",
      payload: {
        runId: run.id,
        deployTarget: "local",
        artifactPath: "output",
        workspacePath: "dist",
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it("rejects an artifactPath that traverses out of the run's artifacts", async () => {
    harness = await createApiHarness({ onExec: happyExec() });
    const { app } = harness;
    const run = (await createRun(app, OWNER_A)).json<RunWire>();
    await waitForRunStatus(app, OWNER_A, run.id, "succeeded");

    // `..` would point the deploy at another run's (another tenant's)
    // artifact directory; it must be rejected up front.
    for (const artifactPath of ["../other-run", "a/../../b", "/etc"]) {
      const res = await injectAs(app, OWNER_A, {
        method: "POST",
        url: "/deployments",
        payload: { runId: run.id, deployTarget: "local", artifactPath },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({
        error: { code: "VALIDATION_ERROR" },
      });
    }
  });

  it("lists a run's deployments, owner-scoped", async () => {
    harness = await createApiHarness({ onExec: happyExec() });
    const h = harness;
    const { app } = h;
    const run = (await createRun(app, OWNER_A)).json<RunWire>();
    await waitForRunStatus(app, OWNER_A, run.id, "succeeded");
    await waitFor(() => h.provider.destroyCalls === 1);

    const created = await injectAs(app, OWNER_A, {
      method: "POST",
      url: "/deployments",
      payload: { runId: run.id, deployTarget: "local", artifactPath: "output" },
    });
    expect(created.statusCode).toBe(201);
    const deployment = created.json<DeploymentWire>();

    const listed = await injectAs(app, OWNER_A, {
      method: "GET",
      url: `/deployments?runId=${run.id}`,
    });
    expect(listed.statusCode).toBe(200);
    const { deployments } = listed.json<{ deployments: DeploymentWire[] }>();
    expect(deployments.map((d) => d.id)).toContain(deployment.id);

    // Another owner cannot see the run's deployments (non-existence over 403).
    const crossTenant = await injectAs(app, OWNER_B, {
      method: "GET",
      url: `/deployments?runId=${run.id}`,
    });
    expect(crossTenant.statusCode).toBe(404);

    // Drive to a terminal state so the async deploy finishes before the
    // harness closes the DB.
    const start = Date.now();
    while (Date.now() - start < 3000) {
      const res = await injectAs(app, OWNER_A, {
        method: "GET",
        url: `/deployments/${deployment.id}`,
      });
      const status = res.json<DeploymentWire>().status;
      if (status === "succeeded" || status === "failed") break;
      await new Promise((r) => setTimeout(r, 10));
    }
  });

  it("rejects an unknown deploy target synchronously", async () => {
    harness = await createApiHarness({ onExec: happyExec() });
    const { app } = harness;
    const run = (await createRun(app, OWNER_A)).json<RunWire>();
    await waitForRunStatus(app, OWNER_A, run.id, "succeeded");

    const res = await injectAs(app, OWNER_A, {
      method: "POST",
      url: "/deployments",
      payload: { runId: run.id, deployTarget: "ghost" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      error: { code: "DEPLOY_NOT_CONFIGURED" },
    });
  });
});

describe("§8 secret hygiene end to end", () => {
  it("secret values never appear in logs, artifacts, or API responses", async () => {
    const secret = "super-secret-token-value";
    harness = await createApiHarness({
      secretsEnv: { API_KEY: secret },
      onExec: (call, { files, opts }) => {
        if (call.command[0] !== "git") {
          // The agent echoes the secret to stdout; the pipeline must redact it.
          opts.onOutput?.({ stream: "stdout", data: `using ${secret}` });
          // The agent also writes the secret into an output file; artifact
          // collection must redact the persisted bytes.
          files.set(
            "output/index.html",
            Buffer.from(`<h1>done with ${secret}</h1>`),
          );
        }
        return { exitCode: 0 };
      },
    });
    const { app } = harness;

    const created = await createRun(app, OWNER_A, {
      secretRefs: ["API_KEY"],
    });
    // The run response carries the reference name only, never the value.
    expect(created.body).toContain("API_KEY");
    expect(created.body).not.toContain(secret);
    const run = created.json<RunWire>();
    await waitForRunStatus(app, OWNER_A, run.id, "succeeded");

    const logs = await injectAs(app, OWNER_A, {
      method: "GET",
      url: `/runs/${run.id}/logs`,
    });
    expect(logs.body).not.toContain(secret);
    expect(logs.body).toContain("[REDACTED]");

    const artifacts = await injectAs(app, OWNER_A, {
      method: "GET",
      url: `/runs/${run.id}/artifacts`,
    });
    expect(artifacts.body).not.toContain(secret);
    const file = await injectAs(app, OWNER_A, {
      method: "GET",
      url: `/runs/${run.id}/artifacts/output/index.html`,
    });
    expect(file.body).not.toContain(secret);
    expect(file.body).toContain("[REDACTED]");

    const detail = await injectAs(app, OWNER_A, {
      method: "GET",
      url: `/runs/${run.id}`,
    });
    expect(detail.body).not.toContain(secret);
  });
});
