import { describe, expect, test } from "vitest";
import { Redactor } from "../../../src/core/secrets/redactor.js";
import {
  SecretNotFoundError,
  resolveSecrets,
} from "../../../src/core/secrets/resolver.js";

describe("resolveSecrets", () => {
  test("resolves references and registers their values for redaction", () => {
    const redactor = new Redactor(3);
    const env = { ANTHROPIC_API_KEY: "sk-abc123456", OTHER: "ignored" };

    const resolved = resolveSecrets(["ANTHROPIC_API_KEY"], redactor, env);

    expect(resolved).toEqual({ ANTHROPIC_API_KEY: "sk-abc123456" });
    expect(redactor.redact("key is sk-abc123456")).toBe("key is [REDACTED]");
  });

  test("throws SECRET_NOT_FOUND for a missing reference", () => {
    const redactor = new Redactor();
    expect(() => resolveSecrets(["MISSING"], redactor, {})).toThrow(
      SecretNotFoundError,
    );
    try {
      resolveSecrets(["MISSING"], redactor, {});
    } catch (err) {
      expect((err as SecretNotFoundError).code).toBe("SECRET_NOT_FOUND");
      expect((err as SecretNotFoundError).reference).toBe("MISSING");
    }
  });

  test("treats an empty-string env value as missing", () => {
    const redactor = new Redactor();
    expect(() => resolveSecrets(["BLANK"], redactor, { BLANK: "" })).toThrow(
      SecretNotFoundError,
    );
  });

  test("fails on the first missing reference", () => {
    const redactor = new Redactor(3);
    const env = { PRESENT: "value123" };
    expect(() => resolveSecrets(["PRESENT", "ABSENT"], redactor, env)).toThrow(
      SecretNotFoundError,
    );
  });

  test("returns an empty map for no references", () => {
    const redactor = new Redactor();
    expect(resolveSecrets([], redactor, {})).toEqual({});
    expect(redactor.size).toBe(0);
  });
});
