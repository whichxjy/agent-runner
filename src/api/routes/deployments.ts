import {
  createDeployment,
  getDeployment,
  listDeployments,
} from "../../core/deployments/deployment-service.js";
import { DeployNotConfiguredError } from "../../core/errors.js";
import { serializeDeployment } from "../serializers.js";
import {
  createDeploymentBodySchema,
  deploymentIdParamsSchema,
  deploymentListResponseSchema,
  deploymentResponseSchema,
  listDeploymentsQuerySchema,
} from "../schemas/deployments.js";
import type { ApiDeps } from "../context.js";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";

/**
 * Deployments routes (docs/design/api-design.md §3). Uniform async: create
 * persists a `pending` record (+ audit) and returns `201`, then the async
 * deploy task (wired via `onDeploymentCreated`) drives it to a terminal state;
 * clients poll `GET /deployments/:id`. Unknown/disabled targets are rejected
 * synchronously with `400 DEPLOY_NOT_CONFIGURED` before any record is written.
 */
export function deploymentsRoutes(deps: ApiDeps): FastifyPluginAsyncZod {
  return (app) => {
    // ── POST /deployments ──────────────────────────────────────
    app.post(
      "/deployments",
      {
        schema: {
          body: createDeploymentBodySchema,
          response: { 201: deploymentResponseSchema },
        },
      },
      (request, reply) => {
        const body = request.body;
        // Reject unknown targets up front so the client learns synchronously
        // rather than by polling a failed record.
        if (!deps.deployRegistry.has(body.deployTarget)) {
          throw new DeployNotConfiguredError(body.deployTarget);
        }
        const deployment = createDeployment(
          deps.db,
          {
            ownerId: request.ownerId,
            runId: body.runId,
            deployTarget: body.deployTarget,
            // `workspacePath` is an alias for `artifactPath` (see schema).
            artifactPath: body.artifactPath ?? body.workspacePath ?? null,
          },
          { onCreated: deps.onDeploymentCreated },
        );
        reply.status(201);
        return serializeDeployment(deployment);
      },
    );

    // ── GET /deployments?runId=… ───────────────────────────────
    app.get(
      "/deployments",
      {
        schema: {
          querystring: listDeploymentsQuerySchema,
          response: { 200: deploymentListResponseSchema },
        },
      },
      (request) => ({
        deployments: listDeployments(
          deps.db,
          request.ownerId,
          request.query.runId,
        ).map(serializeDeployment),
      }),
    );

    // ── GET /deployments/:id ───────────────────────────────────
    app.get(
      "/deployments/:id",
      {
        schema: {
          params: deploymentIdParamsSchema,
          response: { 200: deploymentResponseSchema },
        },
      },
      (request) =>
        serializeDeployment(
          getDeployment(deps.db, request.ownerId, request.params.id),
        ),
    );

    return Promise.resolve();
  };
}
