import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

/**
 * Locate and read the demo stub agent script (`agent-stub/stub-agent.mjs`),
 * which the executor injects at provisioning for stub runs only (§3.3).
 *
 * The path is resolved relative to this module. The app runs from `src` via
 * tsx (`pnpm dev` / `pnpm start`), so the `.mjs` is found alongside the source
 * tree. A future `dist`-based run target must copy `agent-stub/*.mjs` into the
 * build output, since `tsc` does not emit non-TS files.
 */
const STUB_AGENT_URL = new URL(
  "../../agent-stub/stub-agent.mjs",
  import.meta.url,
);

/** Read the stub agent source bytes. */
export function readStubAgentSource(): Promise<Buffer> {
  return readFile(fileURLToPath(STUB_AGENT_URL));
}
