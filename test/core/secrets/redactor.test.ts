import { describe, expect, test } from "vitest";
import {
  REDACTION_PLACEHOLDER,
  Redactor,
  createRedactor,
} from "../../../src/core/secrets/redactor.js";

describe("Redactor", () => {
  test("replaces every occurrence of a registered value", () => {
    const r = new Redactor();
    r.register("s3cr3t-value");
    expect(r.redact("token=s3cr3t-value again s3cr3t-value")).toBe(
      `token=${REDACTION_PLACEHOLDER} again ${REDACTION_PLACEHOLDER}`,
    );
  });

  test("returns text unchanged when nothing is registered", () => {
    const r = new Redactor();
    expect(r.redact("nothing to hide")).toBe("nothing to hide");
  });

  test("does not register values shorter than the minimum length", () => {
    const r = new Redactor(6);
    r.register("true");
    expect(r.size).toBe(0);
    expect(r.redact("value is true")).toBe("value is true");
  });

  test("registers values at exactly the minimum length", () => {
    const r = new Redactor(6);
    r.register("abcdef");
    expect(r.size).toBe(1);
    expect(r.redact("x=abcdef")).toBe(`x=${REDACTION_PLACEHOLDER}`);
  });

  test("deduplicates repeated registrations", () => {
    const r = new Redactor();
    r.register("longsecret");
    r.register("longsecret");
    expect(r.size).toBe(1);
  });

  test("redacts longest-first so overlapping secrets fully hide", () => {
    const r = new Redactor(3);
    r.register("abcdef");
    r.register("abc");
    // Longest-first: "abcdef" is replaced whole, not left as "[REDACTED]def".
    expect(r.redact("abcdef")).toBe(REDACTION_PLACEHOLDER);
  });

  test("handles values containing regex metacharacters literally", () => {
    const r = new Redactor(3);
    r.register("a.*b+c");
    expect(r.redact("x a.*b+c y aXbc")).toBe(
      `x ${REDACTION_PLACEHOLDER} y aXbc`,
    );
  });

  test("registerAll registers each value", () => {
    const r = new Redactor(3);
    r.registerAll(["alpha", "bravo", "no"]);
    expect(r.size).toBe(2);
  });

  test("createRedactor factory honours the min length", () => {
    const r = createRedactor(10);
    r.register("shortish");
    expect(r.size).toBe(0);
  });
});
