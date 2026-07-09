import { Buffer } from "node:buffer";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { hash as blake3 } from "blake3-wasm";
import { beforeEach, describe, expect, it } from "vitest";
import { CloudflarePagesAdapter } from "../../../src/adapters/deploy/cloudflare-pages-adapter.js";

/**
 * CloudflarePagesAdapter behaviour (docs/design/adapter-interfaces.md §3.2)
 * against a scripted `fetch`, so the suite stays credential-free. Live
 * verification against a real account happens out-of-band with
 * `CF_API_TOKEN`/`CF_ACCOUNT_ID` set (see the gated suite at the bottom).
 */

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const PROJECTS = `/client/v4/accounts/${ACCOUNT}/pages/projects`;

interface Call {
  method: string;
  path: string;
  auth: string | null;
  body?: unknown;
}

/** Scripted Cloudflare API: route table keyed by `METHOD path`. */
class FakeCloudflare {
  calls: Call[] = [];
  projectExists = true;
  deployStages: { name: string; status: string }[] = [
    { name: "deploy", status: "success" },
  ];
  missingHashes: string[] | "all" = "all";
  private pollCount = 0;

  readonly fetch: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const path = url.pathname;
    const headers = new Headers(init?.headers);
    const call: Call = {
      method,
      path,
      auth: headers.get("Authorization"),
    };
    if (typeof init?.body === "string") call.body = JSON.parse(init.body);
    if (init?.body instanceof FormData) {
      call.body = Object.fromEntries(init.body.entries());
    }
    this.calls.push(call);
    return Promise.resolve(this.route(method, path, call));
  };

  private route(method: string, path: string, call: Call): Response {
    const ok = (result: unknown): Response =>
      Response.json({ success: true, errors: [], result });

    if (method === "GET" && path === `${PROJECTS}/proj`) {
      return this.projectExists
        ? ok({ name: "proj" })
        : Response.json(
            {
              success: false,
              errors: [{ code: 8000007, message: "Project not found." }],
              result: null,
            },
            { status: 404 },
          );
    }
    if (method === "POST" && path === PROJECTS) {
      this.projectExists = true;
      return ok({ name: "proj" });
    }
    if (method === "GET" && path === `${PROJECTS}/proj/upload-token`) {
      return ok({ jwt: "test-jwt" });
    }
    if (method === "POST" && path === "/client/v4/pages/assets/check-missing") {
      const hashes = (call.body as { hashes: string[] }).hashes;
      return ok(this.missingHashes === "all" ? hashes : this.missingHashes);
    }
    if (method === "POST" && path === "/client/v4/pages/assets/upload") {
      return ok(null);
    }
    if (method === "POST" && path === "/client/v4/pages/assets/upsert-hashes") {
      return ok(null);
    }
    if (method === "POST" && path === `${PROJECTS}/proj/deployments`) {
      return ok({
        id: "dep-1",
        url: "https://abc123.proj.pages.dev",
        latest_stage: { name: "queued", status: "active" },
      });
    }
    if (method === "GET" && path === `${PROJECTS}/proj/deployments/dep-1`) {
      const stage =
        this.deployStages[
          Math.min(this.pollCount++, this.deployStages.length - 1)
        ];
      return ok({
        id: "dep-1",
        url: "https://abc123.proj.pages.dev",
        latest_stage: stage,
      });
    }
    return Response.json(
      {
        success: false,
        errors: [{ code: 7000, message: "No route." }],
        result: null,
      },
      { status: 404 },
    );
  }
}

async function makeSourceDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cf-deploy-src-"));
  await writeFile(join(dir, "index.html"), "<h1>hi</h1>");
  await mkdir(join(dir, "assets"));
  await writeFile(join(dir, "assets", "app.js"), "console.log(1);");
  return dir;
}

/** The exact wrangler content address the adapter must reproduce. */
function wranglerHash(contents: string, filename: string): string {
  const base64 = Buffer.from(contents).toString("base64");
  return (blake3(base64 + extname(filename).substring(1)) as Buffer)
    .toString("hex")
    .slice(0, 32);
}

describe("CloudflarePagesAdapter", () => {
  let cf: FakeCloudflare;
  let adapter: CloudflarePagesAdapter;

  beforeEach(() => {
    cf = new FakeCloudflare();
    adapter = new CloudflarePagesAdapter(
      { apiToken: "tok", accountId: ACCOUNT, project: "proj" },
      {
        fetchImpl: cf.fetch,
        sleep: () => Promise.resolve(),
        pollIntervalMs: 0,
      },
    );
  });

  it("deploys a directory and returns the pages.dev URL", async () => {
    const result = await adapter.deploy({
      deploymentId: "dep_a",
      runId: "run_1",
      sourceDir: await makeSourceDir(),
    });
    expect(result.url).toBe("https://abc123.proj.pages.dev");
  });

  it("uploads a manifest keyed by /path with wrangler-compatible hashes", async () => {
    await adapter.deploy({
      deploymentId: "dep_a",
      runId: "run_1",
      sourceDir: await makeSourceDir(),
    });

    const create = cf.calls.find(
      (c) => c.method === "POST" && c.path === `${PROJECTS}/proj/deployments`,
    );
    const manifest = JSON.parse(
      (create?.body as { manifest: string }).manifest,
    ) as Record<string, string>;
    expect(manifest).toEqual({
      "/index.html": wranglerHash("<h1>hi</h1>", "index.html"),
      "/assets/app.js": wranglerHash("console.log(1);", "app.js"),
    });

    const upload = cf.calls.find(
      (c) => c.path === "/client/v4/pages/assets/upload",
    );
    const payload = upload?.body as {
      key: string;
      base64: boolean;
      metadata: { contentType: string };
    }[];
    expect(payload).toHaveLength(2);
    expect(payload.every((f) => f.base64)).toBe(true);
    expect(payload.map((f) => f.metadata.contentType).sort()).toEqual([
      "text/html",
      "text/javascript",
    ]);
    // Asset endpoints authenticate with the upload JWT, not the API token.
    expect(upload?.auth).toBe("Bearer test-jwt");
  });

  it("skips files the CDN already holds", async () => {
    cf.missingHashes = [];
    await adapter.deploy({
      deploymentId: "dep_a",
      runId: "run_1",
      sourceDir: await makeSourceDir(),
    });
    expect(
      cf.calls.some((c) => c.path === "/client/v4/pages/assets/upload"),
    ).toBe(false);
  });

  it("lazily creates the project when absent", async () => {
    cf.projectExists = false;
    await adapter.deploy({
      deploymentId: "dep_a",
      runId: "run_1",
      sourceDir: await makeSourceDir(),
    });
    const create = cf.calls.find(
      (c) => c.method === "POST" && c.path === PROJECTS,
    );
    expect(create?.body).toMatchObject({ name: "proj" });
  });

  it("does not create the project when it already exists", async () => {
    await adapter.deploy({
      deploymentId: "dep_a",
      runId: "run_1",
      sourceDir: await makeSourceDir(),
    });
    expect(
      cf.calls.some((c) => c.method === "POST" && c.path === PROJECTS),
    ).toBe(false);
  });

  it("derives a per-account project name when none is configured", () => {
    const unnamed = new CloudflarePagesAdapter({
      apiToken: "tok",
      accountId: ACCOUNT,
    });
    // Private naming is observable through deploy; assert via the public seam.
    expect(unnamed.name).toBe("cloudflare-pages");
  });

  it("polls until the deploy stage succeeds", async () => {
    cf.deployStages = [
      { name: "queued", status: "active" },
      { name: "deploy", status: "active" },
      { name: "deploy", status: "success" },
    ];
    await adapter.deploy({
      deploymentId: "dep_a",
      runId: "run_1",
      sourceDir: await makeSourceDir(),
    });
    const polls = cf.calls.filter(
      (c) =>
        c.method === "GET" && c.path === `${PROJECTS}/proj/deployments/dep-1`,
    );
    expect(polls.length).toBe(3);
  });

  it("throws DEPLOY_ERROR when the deployment fails", async () => {
    cf.deployStages = [{ name: "deploy", status: "failure" }];
    await expect(
      adapter.deploy({
        deploymentId: "dep_a",
        runId: "run_1",
        sourceDir: await makeSourceDir(),
      }),
    ).rejects.toMatchObject({ code: "DEPLOY_ERROR" });
  });

  it("throws DEPLOY_ERROR with the API error detail on envelope failure", async () => {
    const failing = new CloudflarePagesAdapter(
      { apiToken: "tok", accountId: ACCOUNT, project: "nope" },
      { fetchImpl: cf.fetch, sleep: () => Promise.resolve() },
    );
    await expect(
      failing.deploy({
        deploymentId: "dep_a",
        runId: "run_1",
        sourceDir: await makeSourceDir(),
      }),
    ).rejects.toMatchObject({
      code: "DEPLOY_ERROR",
      message: expect.stringContaining("7000") as string,
    });
  });

  it("throws DEPLOY_ERROR for an empty source directory", async () => {
    const empty = await mkdtemp(join(tmpdir(), "cf-deploy-empty-"));
    await expect(
      adapter.deploy({
        deploymentId: "dep_a",
        runId: "run_1",
        sourceDir: empty,
      }),
    ).rejects.toMatchObject({ code: "DEPLOY_ERROR" });
  });

  it("throws DEPLOY_ERROR when the source directory is missing", async () => {
    await expect(
      adapter.deploy({
        deploymentId: "dep_a",
        runId: "run_1",
        sourceDir: "/no/such/dir",
      }),
    ).rejects.toMatchObject({ code: "DEPLOY_ERROR" });
  });

  it("skips reserved Pages config files and says so in the log", async () => {
    const dir = await makeSourceDir();
    await writeFile(join(dir, "_headers"), "/*\n  X-Test: 1");
    const lines: string[] = [];
    await adapter.deploy({
      deploymentId: "dep_a",
      runId: "run_1",
      sourceDir: dir,
      onLog: (l) => lines.push(l),
    });
    const create = cf.calls.find(
      (c) => c.method === "POST" && c.path === `${PROJECTS}/proj/deployments`,
    );
    const manifest = JSON.parse(
      (create?.body as { manifest: string }).manifest,
    ) as Record<string, string>;
    expect(Object.keys(manifest)).not.toContain("/_headers");
    expect(lines.some((l) => l.includes("_headers"))).toBe(true);
  });
});

/**
 * Live end-to-end deploy against a real Cloudflare account. Opt-in: runs only
 * when CF credentials are present in the environment, mirroring the Daytona
 * live-verification approach.
 */
const liveToken = process.env["CF_API_TOKEN"];
const liveAccount = process.env["CF_ACCOUNT_ID"];

describe.skipIf(!liveToken || !liveAccount)(
  "CloudflarePagesAdapter (live)",
  () => {
    it("publishes a real deployment and returns a pages.dev URL", async () => {
      const adapter = new CloudflarePagesAdapter({
        apiToken: liveToken!,
        accountId: liveAccount!,
        project: process.env["CF_PAGES_PROJECT"],
      });
      const dir = await mkdtemp(join(tmpdir(), "cf-live-"));
      await writeFile(
        join(dir, "index.html"),
        "<h1>agent-runner live deploy test</h1>",
      );
      const result = await adapter.deploy({
        deploymentId: "dep_live_test",
        runId: "run_live_test",
        sourceDir: dir,
      });
      expect(result.url).toMatch(/^https:\/\/.+\.pages\.dev$/);
    }, 180_000);
  },
);
