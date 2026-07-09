import { getDeploymentById } from "../../storage/repositories/deployment-repository.js";
import { inferContentType } from "../../core/runs/artifact-collector.js";
import type { ApiDeps } from "../context.js";
import type { FastifyPluginAsync } from "fastify";

/**
 * Public preview route (docs/design/api-design.md §4, security §5).
 *
 * NOT tenant-scoped by design: the unguessable `deploymentId` is the capability
 * ("URL as capability"), so there is no `X-Owner-Id` hook here. Only resolves
 * for `local`-target deployments that have `succeeded`; anything else is a 404
 * (existence not revealed). Bytes are streamed from the run's persisted
 * artifacts via the same traversal-safe store the collector wrote them with.
 */
export function previewRoutes(deps: ApiDeps): FastifyPluginAsync {
  return (app) => {
    app.get<{ Params: { deploymentId: string; "*": string } }>(
      "/preview/:deploymentId/*",
      async (request, reply) => {
        const { deploymentId } = request.params;
        const deployment = getDeploymentById(deps.db, deploymentId);
        if (
          !deployment ||
          deployment.deployTarget !== "local" ||
          deployment.status !== "succeeded"
        ) {
          return reply.callNotFound();
        }

        // Resolve the requested subpath within the deployment's source dir.
        const requested = request.params["*"] || "index.html";
        const rel = deployment.artifactPath
          ? `${deployment.artifactPath.replace(/\/+$/, "")}/${requested}`
          : requested;

        const size = await deps.artifactStore.size(deployment.runId, rel);
        if (size === undefined) return reply.callNotFound();

        reply.header("Content-Type", inferContentType(rel));
        reply.header("Content-Length", size);
        return reply.send(
          deps.artifactStore.createReadStream(deployment.runId, rel),
        );
      },
    );

    return Promise.resolve();
  };
}
