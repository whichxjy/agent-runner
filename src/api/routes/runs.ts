import {
  cancelRun,
  countRuns,
  createRun,
  getRun,
  listRuns,
} from "../../core/runs/run-service.js";
import { ArtifactNotFoundError } from "../../core/errors.js";
import {
  getArtifactByPath,
  listArtifactsForRun,
} from "../../storage/repositories/artifact-repository.js";
import { queryLogs } from "../../storage/repositories/run-log-repository.js";
import {
  serializeArtifact,
  serializeLogEntry,
  serializeRun,
  serializeRunSummary,
} from "../serializers.js";
import { paginationQuerySchema } from "../schemas/common.js";
import {
  artifactListResponseSchema,
  artifactPathParamsSchema,
  cancelResponseSchema,
  createRunBodySchema,
  createRunHeadersSchema,
  logsQuerySchema,
  logsResponseSchema,
  runIdParamsSchema,
  runListResponseSchema,
  runResponseSchema,
} from "../schemas/runs.js";
import type { ApiDeps } from "../context.js";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";

/**
 * Runs routes (docs/design/api-design.md §2). Each handler is a thin adapter:
 * validate (via the bound Zod schema), resolve the tenant from `request.ownerId`
 * (set by the tenancy hook), call the existing owner-scoped service, and shape
 * the response. Ownership for sub-resources (logs, artifacts) is enforced by a
 * `getRun` call first, so a cross-tenant id yields `404 RUN_NOT_FOUND`.
 */
export function runsRoutes(deps: ApiDeps): FastifyPluginAsyncZod {
  return (app) => {
    // ── POST /runs ─────────────────────────────────────────────
    app.post(
      "/runs",
      {
        schema: {
          body: createRunBodySchema,
          headers: createRunHeadersSchema,
          response: { 200: runResponseSchema, 202: runResponseSchema },
        },
      },
      (request, reply) => {
        const body = request.body;
        const idempotencyKey = request.headers["idempotency-key"];
        const { run, replayed } = createRun(
          deps.db,
          {
            ownerId: request.ownerId,
            sourceRepoUrl: body.source.repoUrl,
            sourceRef: body.source.ref ?? null,
            agentType: body.agentType,
            prompt: body.prompt,
            provider: body.provider,
            env: body.env,
            secretRefs: body.secretRefs,
            timeoutSeconds:
              body.timeoutSeconds ?? deps.config.runs.defaultTimeoutSeconds,
            artifactPaths: body.artifactPaths,
            idempotencyKey: idempotencyKey ?? null,
          },
          { onCreated: deps.onRunCreated },
        );
        reply.status(replayed ? 200 : 202);
        return serializeRun(run);
      },
    );

    // ── GET /runs ──────────────────────────────────────────────
    app.get(
      "/runs",
      {
        schema: {
          querystring: paginationQuerySchema,
          response: { 200: runListResponseSchema },
        },
      },
      (request) => {
        const { limit, offset } = request.query;
        const { items } = listRuns(deps.db, request.ownerId, { limit, offset });
        const total = countRuns(deps.db, request.ownerId);
        return { items: items.map(serializeRunSummary), limit, offset, total };
      },
    );

    // ── GET /runs/:id ──────────────────────────────────────────
    app.get(
      "/runs/:id",
      {
        schema: {
          params: runIdParamsSchema,
          response: { 200: runResponseSchema },
        },
      },
      (request) =>
        serializeRun(getRun(deps.db, request.ownerId, request.params.id)),
    );

    // ── GET /runs/:id/logs ─────────────────────────────────────
    app.get(
      "/runs/:id/logs",
      {
        schema: {
          params: runIdParamsSchema,
          querystring: logsQuerySchema,
          response: { 200: logsResponseSchema },
        },
      },
      (request) => {
        // Ownership first: throws 404 for a cross-tenant/unknown run.
        const run = getRun(deps.db, request.ownerId, request.params.id);
        const { after, limit } = request.query;
        const entries = queryLogs(deps.db, run.id, { after, limit });
        const last = entries.at(-1);
        const nextAfter = last ? last.seq : (after ?? 0);
        return {
          runId: run.id,
          entries: entries.map(serializeLogEntry),
          nextAfter,
          runStatus: run.status,
        };
      },
    );

    // ── POST /runs/:id/cancel ──────────────────────────────────
    app.post(
      "/runs/:id/cancel",
      {
        schema: {
          params: runIdParamsSchema,
          response: { 200: cancelResponseSchema },
        },
      },
      (request) => {
        const run = cancelRun(deps.db, request.ownerId, request.params.id, {
          onCancelled: deps.onRunCancelled,
        });
        return { id: run.id, status: run.status };
      },
    );

    // ── GET /runs/:id/artifacts ────────────────────────────────
    app.get(
      "/runs/:id/artifacts",
      {
        schema: {
          params: runIdParamsSchema,
          response: { 200: artifactListResponseSchema },
        },
      },
      (request) => {
        const run = getRun(deps.db, request.ownerId, request.params.id);
        const items = listArtifactsForRun(deps.db, run.id).map(
          serializeArtifact,
        );
        return { runId: run.id, items };
      },
    );

    // ── GET /runs/:id/artifacts/*  (stream one file) ───────────
    app.get(
      "/runs/:id/artifacts/*",
      { schema: { params: artifactPathParamsSchema } },
      (request, reply) => {
        const run = getRun(deps.db, request.ownerId, request.params.id);
        const path = request.params["*"];
        const artifact = getArtifactByPath(deps.db, run.id, path);
        if (!artifact) throw new ArtifactNotFoundError(path);

        reply.header("Content-Type", artifact.contentType);
        reply.header("Content-Length", artifact.size);
        return reply.send(deps.artifactStore.createReadStream(run.id, path));
      },
    );

    return Promise.resolve();
  };
}
