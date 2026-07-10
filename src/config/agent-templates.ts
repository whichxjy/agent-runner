import { z } from "zod";
import { AGENT_TOOLING_DIR } from "../core/runs/workspace-filter.js";

/**
 * Agent template registry (architecture.md §3.2 / §5).
 *
 * Maps an `agentType` to the command used to launch the agent, any setup
 * commands run during provisioning, and plain (non-secret) env vars.
 *
 * The tenant prompt is substituted as a discrete argv element, never
 * interpolated into a shell string (§3.3). Templates declare where the prompt
 * goes with the `{{PROMPT}}` placeholder token inside `command`; the executor
 * replaces exactly that element with the raw prompt value. A template with no
 * placeholder receives the prompt appended as the final argv element.
 */

export const PROMPT_PLACEHOLDER = "{{PROMPT}}";

/**
 * Where the claude-code CLI is installed inside the workspace. Lives under
 * AGENT_TOOLING_DIR so the install never shows up in artifacts or in the
 * changes.patch diff (see `core/runs/workspace-filter.ts`).
 */
const CLAUDE_CLI_PREFIX = `${AGENT_TOOLING_DIR}/claude-cli`;

/**
 * Where the executor injects the demo stub agent script for stub runs. Lives
 * under AGENT_TOOLING_DIR for the same reason as the claude-code CLI install:
 * the workspace filter and the changes.patch git pathspecs both exclude that
 * prefix, so the injected script never shows up as the agent's own output.
 */
export const STUB_AGENT_PATH = `${AGENT_TOOLING_DIR}/stub-agent.mjs`;

const commandSchema = z
  .array(z.string().min(1))
  .min(1, "command must have at least the binary as command[0]");

const agentTemplateSchema = z.object({
  /** argv form. command[0] is the binary. May contain PROMPT_PLACEHOLDER. */
  command: commandSchema,
  /** Commands run during provisioning, before the agent (argv form each). */
  setupCommands: z.array(commandSchema).default([]),
  /** Plain, non-secret env vars merged into the agent process env. */
  env: z.record(z.string(), z.string()).default({}),
});

export type AgentTemplate = z.infer<typeof agentTemplateSchema>;

const registrySchema = z.record(z.string().min(1), agentTemplateSchema);

export type AgentTemplateRegistry = z.infer<typeof registrySchema>;

/**
 * Built-in templates for v1.
 *
 * `stub` is the demo agent (injected at provisioning for stub runs only); it
 * needs no credentials and is what the credential-free demo path and most
 * tests exercise. `claude-code` is a realistic wiring; it expects its API
 * credentials via the run's `secretRefs`, not here. Only agents that can
 * actually run out of the box are built in; adding another (codex, hermes, …)
 * is one more entry in this map — or, without touching source, an entry in
 * the `AGENT_TEMPLATES_JSON` operator override (see `loadConfig`).
 */
// Insertion order is the display order (`GET /meta` → UI selects): real
// agents first, the demo stub last.
const BUILTIN_TEMPLATES: AgentTemplateRegistry = {
  "claude-code": {
    // Workspace-local install (no assumption that the runtime user may write
    // to the global npm prefix), but under the AGENT_TOOLING_DIR prefix so the
    // cloned repo tree stays untouched: `npm --prefix` confines package.json,
    // the lockfile, and node_modules to that directory, which the workspace
    // filter and the changes.patch pathspecs both exclude. Installing at the
    // workspace root would pollute the agent's diff with our own tooling.
    // `--dangerously-skip-permissions` lets the agent edit files
    // non-interactively — acceptable because the runtime is a disposable,
    // isolated per-run sandbox.
    //
    // Note: `--print` buffers the result until the run finishes, so the log
    // view shows nothing while the agent works. Streaming would need
    // `--output-format stream-json --verbose` plus a renderer for the JSON
    // event lines.
    command: [
      `${CLAUDE_CLI_PREFIX}/node_modules/.bin/claude`,
      "--print",
      "--dangerously-skip-permissions",
      PROMPT_PLACEHOLDER,
    ],
    // The CLI's postinstall (native binary download) runs as part of `npm
    // install`; the default Daytona image has `ignore-scripts=false`
    // (verified). A custom DAYTONA_IMAGE with `ignore-scripts=true` would
    // need an extra `node .../claude-code/install.cjs` setup command via the
    // AGENT_TEMPLATES_JSON override.
    setupCommands: [
      [
        "npm",
        "install",
        "--prefix",
        CLAUDE_CLI_PREFIX,
        "@anthropic-ai/claude-code",
      ],
    ],
    env: {},
  },
  stub: {
    command: ["node", STUB_AGENT_PATH, PROMPT_PLACEHOLDER],
    setupCommands: [],
    env: {},
  },
};

/**
 * Validate and build the agent template registry. Operator overrides (e.g.
 * `AGENT_TEMPLATES_JSON`) are validated and merged *onto* the built-ins: an
 * existing key replaces that built-in wholesale, a new key adds an agent type.
 * Throws a ZodError if any template is malformed so startup fails fast.
 */
export function buildAgentTemplates(
  overrides?: unknown,
): AgentTemplateRegistry {
  const base = registrySchema.parse(BUILTIN_TEMPLATES);
  if (overrides === undefined) return base;
  return { ...base, ...registrySchema.parse(overrides) };
}

/** Look up a template by agentType. Returns undefined if unknown. */
export function getAgentTemplate(
  registry: AgentTemplateRegistry,
  agentType: string,
): AgentTemplate | undefined {
  return registry[agentType];
}

/**
 * Produce the concrete argv for launching an agent, substituting the prompt.
 * Every occurrence of PROMPT_PLACEHOLDER is replaced with the raw prompt; if
 * the template has no placeholder, the prompt is appended as the last element.
 * The prompt is always a discrete argv element — never shell-interpolated.
 */
export function resolveCommand(
  template: AgentTemplate,
  prompt: string,
): string[] {
  const hasPlaceholder = template.command.includes(PROMPT_PLACEHOLDER);
  if (!hasPlaceholder) {
    return [...template.command, prompt];
  }
  return template.command.map((arg) =>
    arg === PROMPT_PLACEHOLDER ? prompt : arg,
  );
}
