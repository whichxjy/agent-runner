import { SecretNotFoundError } from "../errors.js";
import type { Redactor } from "./redactor.js";

export { SecretNotFoundError } from "../errors.js";

/**
 * Secret reference resolution (docs/design/security-and-observability.md §2.1).
 *
 * A run stores only reference *names* (`secret_refs_json`, e.g.
 * `["ANTHROPIC_API_KEY"]`). Values live exclusively in the control plane's
 * process environment. At execution time each name is resolved from `env` and
 * the resolved value is registered with the run's {@link Redactor} so it can
 * never be persisted to logs or artifacts.
 *
 * A missing reference fails the run with {@link SecretNotFoundError}
 * (`error_code = SECRET_NOT_FOUND`) before the agent starts — never a silent
 * empty value. Because resolution happens inside the async pipeline, this
 * failure transitions the run to `failed` rather than travelling over HTTP.
 */

/**
 * Resolve `references` against `env`, registering each resolved value with
 * `redactor`, and return the name→value map to inject into the agent process.
 *
 * Throws {@link SecretNotFoundError} on the first missing (or empty) reference.
 * An empty-string env value is treated as missing: a blank secret is almost
 * certainly a misconfiguration and the spec forbids silent empty values.
 */
export function resolveSecrets(
  references: readonly string[],
  redactor: Redactor,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const reference of references) {
    const value = env[reference];
    if (value === undefined || value === "") {
      throw new SecretNotFoundError(reference);
    }
    redactor.register(value);
    resolved[reference] = value;
  }
  return resolved;
}
