import { describe, expect, test } from "vitest";
import { loadConfig } from "../../src/config/env.js";

describe("loadConfig", () => {
  test("applies defaults from an empty environment", () => {
    const cfg = loadConfig({});
    expect(cfg.env).toBe("development");
    expect(cfg.server.port).toBe(3000);
    expect(cfg.server.host).toBe("0.0.0.0");
    expect(cfg.storage.dataDir).toBe("./data");
    expect(cfg.runs.defaultTimeoutSeconds).toBe(3600);
    expect(cfg.runs.maxTimeoutSeconds).toBe(86400);
    expect(cfg.redaction.minLength).toBe(6);
    expect(cfg.daytona.apiKey).toBeUndefined();
    expect(cfg.cloudflarePages.apiToken).toBeUndefined();
  });

  test("parses provided values", () => {
    const cfg = loadConfig({
      NODE_ENV: "production",
      PORT: "8080",
      HOST: "127.0.0.1",
      DATA_DIR: "/var/agent-runner",
      REDACTION_MIN_LENGTH: "8",
      DAYTONA_API_KEY: "dt_key",
      CF_API_TOKEN: "cf_token",
      CF_ACCOUNT_ID: "acct",
    });
    expect(cfg.env).toBe("production");
    expect(cfg.server.port).toBe(8080);
    expect(cfg.server.host).toBe("127.0.0.1");
    expect(cfg.storage.dataDir).toBe("/var/agent-runner");
    expect(cfg.redaction.minLength).toBe(8);
    expect(cfg.daytona.apiKey).toBe("dt_key");
    expect(cfg.cloudflarePages.apiToken).toBe("cf_token");
    expect(cfg.cloudflarePages.accountId).toBe("acct");
  });

  test("rejects a non-numeric port", () => {
    expect(() => loadConfig({ PORT: "not-a-number" })).toThrow();
  });

  test("rejects a timeout above the cap", () => {
    expect(() =>
      loadConfig({ RUN_TIMEOUT_SECONDS_DEFAULT: "999999" }),
    ).toThrow();
  });

  test("rejects an invalid PUBLIC_BASE_URL", () => {
    expect(() => loadConfig({ PUBLIC_BASE_URL: "notaurl" })).toThrow();
  });

  test("parses AGENT_TEMPLATES_JSON into template overrides", () => {
    const cfg = loadConfig({
      AGENT_TEMPLATES_JSON: '{"my-agent":{"command":["my-agent","run"]}}',
    });
    expect(cfg.agents.templateOverrides).toEqual({
      "my-agent": { command: ["my-agent", "run"] },
    });
    expect(loadConfig({}).agents.templateOverrides).toBeUndefined();
  });

  test("rejects malformed AGENT_TEMPLATES_JSON", () => {
    expect(() => loadConfig({ AGENT_TEMPLATES_JSON: "{nope" })).toThrow();
  });
});
