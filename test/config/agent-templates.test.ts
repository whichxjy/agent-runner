import { describe, expect, test } from "vitest";
import {
  buildAgentTemplates,
  getAgentTemplate,
  PROMPT_PLACEHOLDER,
  resolveCommand,
  STUB_AGENT_PATH,
} from "../../src/config/agent-templates.js";

describe("buildAgentTemplates", () => {
  test("returns built-in templates by default", () => {
    const registry = buildAgentTemplates();
    expect(getAgentTemplate(registry, "stub")).toBeDefined();
    expect(getAgentTemplate(registry, "claude-code")).toBeDefined();
    // Not built in: no out-of-the-box install path; added via
    // AGENT_TEMPLATES_JSON when the operator's runtime image provides them.
    expect(getAgentTemplate(registry, "codex")).toBeUndefined();
    expect(getAgentTemplate(registry, "hermes")).toBeUndefined();
    expect(getAgentTemplate(registry, "nope")).toBeUndefined();
  });

  test("claude-code keeps its install out of the repo tree", () => {
    // Everything the template writes must live under the excluded
    // AGENT_TOOLING_DIR prefix, so the install never pollutes artifacts or
    // the changes.patch diff.
    const tpl = getAgentTemplate(buildAgentTemplates(), "claude-code")!;
    expect(tpl.command[0]).toMatch(/^\.agent-runner\//);
    expect(tpl.setupCommands[0]).toContain("--prefix");
    const prefix =
      tpl.setupCommands[0]![tpl.setupCommands[0]!.indexOf("--prefix") + 1];
    expect(prefix).toMatch(/^\.agent-runner\//);
  });

  test("validates overrides and fills defaults", () => {
    const registry = buildAgentTemplates({
      custom: { command: ["run", PROMPT_PLACEHOLDER] },
    });
    const tpl = getAgentTemplate(registry, "custom");
    expect(tpl?.setupCommands).toEqual([]);
    expect(tpl?.env).toEqual({});
  });

  test("overrides merge onto built-ins: add and replace", () => {
    const registry = buildAgentTemplates({
      "claude-code": { command: ["claude-ng", "go", PROMPT_PLACEHOLDER] },
      hermes: { command: ["hermes", "run", PROMPT_PLACEHOLDER] },
    });
    // Replaced built-in.
    expect(getAgentTemplate(registry, "claude-code")?.command[0]).toBe(
      "claude-ng",
    );
    // Added type, with untouched built-ins still present.
    expect(getAgentTemplate(registry, "hermes")).toBeDefined();
    expect(getAgentTemplate(registry, "stub")).toBeDefined();
  });

  test("rejects an empty command", () => {
    expect(() => buildAgentTemplates({ bad: { command: [] } })).toThrow();
  });
});

describe("resolveCommand", () => {
  test("substitutes the placeholder as a discrete argv element", () => {
    const registry = buildAgentTemplates();
    const stub = getAgentTemplate(registry, "stub")!;
    const argv = resolveCommand(stub, "Build a landing page; rm -rf /");
    expect(argv).toEqual([
      "node",
      STUB_AGENT_PATH,
      "Build a landing page; rm -rf /",
    ]);
  });

  test("appends the prompt when no placeholder is present", () => {
    const argv = resolveCommand(
      { command: ["agent", "--go"], setupCommands: [], env: {} },
      "hello",
    );
    expect(argv).toEqual(["agent", "--go", "hello"]);
  });

  test("replaces every placeholder occurrence", () => {
    const argv = resolveCommand(
      {
        command: ["x", PROMPT_PLACEHOLDER, "--also", PROMPT_PLACEHOLDER],
        setupCommands: [],
        env: {},
      },
      "p",
    );
    expect(argv).toEqual(["x", "p", "--also", "p"]);
  });
});
