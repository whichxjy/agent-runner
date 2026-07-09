import {
  countAuditLogs,
  listAuditLogs,
} from "../../core/audit/audit-service.js";
import { serializeAuditLog } from "../serializers.js";
import { paginationQuerySchema } from "../schemas/common.js";
import { auditListResponseSchema } from "../schemas/audit.js";
import type { ApiDeps } from "../context.js";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";

/**
 * Audit routes (docs/design/api-design.md §5). `GET /audit-logs` lists the
 * caller's audit entries, newest first, with the standard pagination envelope.
 */
export function auditRoutes(deps: ApiDeps): FastifyPluginAsyncZod {
  return (app) => {
    app.get(
      "/audit-logs",
      {
        schema: {
          querystring: paginationQuerySchema,
          response: { 200: auditListResponseSchema },
        },
      },
      (request) => {
        const { limit, offset } = request.query;
        const items = listAuditLogs(deps.db, request.ownerId, {
          limit,
          offset,
        });
        const total = countAuditLogs(deps.db, request.ownerId);
        return { items: items.map(serializeAuditLog), limit, offset, total };
      },
    );

    return Promise.resolve();
  };
}
