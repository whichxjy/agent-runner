import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { FastifyPluginAsync } from "fastify";

/**
 * Web console route (docs/design/ui.md §8).
 *
 * Serves the single-page console at `GET /ui` (with `GET /` redirecting to
 * it). Registered in the public scope — the page itself needs no tenancy
 * header; every API call it makes attaches `X-Owner-Id` from the sidebar
 * switcher. The HTML is read from disk per request (same source-relative
 * pattern as the stub-agent source), which works under the tsx-from-`src`
 * run model and picks up edits without a restart.
 */
const UI_INDEX_URL = new URL("../ui/index.html", import.meta.url);

export function uiRoutes(): FastifyPluginAsync {
  return (app) => {
    app.get("/ui", async (_request, reply) => {
      const html = await readFile(fileURLToPath(UI_INDEX_URL), "utf8");
      return reply.type("text/html; charset=utf-8").send(html);
    });

    app.get("/", (_request, reply) => reply.redirect("/ui"));

    return Promise.resolve();
  };
}
