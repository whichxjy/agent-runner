import { missingOwnerHeaderError } from "./errors.js";
import type {
  FastifyReply,
  FastifyRequest,
  HookHandlerDoneFunction,
} from "fastify";

/**
 * Tenancy resolution (docs/design/security-and-observability.md §1).
 *
 * `X-Owner-Id` is an explicit stand-in for real authentication (§9): it is not
 * a production auth mechanism, and the layer is unauthenticated by design. The
 * hook resolves the header once per request, rejecting a missing value with
 * `401 MISSING_OWNER_HEADER`, and decorates `request.ownerId` so route handlers
 * pass it straight into the owner-scoped services.
 *
 * Registered only inside the tenant route group, so public routes
 * (`/preview/*`, `/healthz`) are exempt.
 */

export const OWNER_HEADER = "x-owner-id";

/**
 * `onRequest` hook: resolve and attach the tenant. Uses the `done`-callback
 * signature so Fastify does not wait on a promise; a missing header rejects via
 * `done(error)` so the global handler produces the `MISSING_OWNER_HEADER`
 * envelope.
 */
export function tenancyHook(
  request: FastifyRequest,
  _reply: FastifyReply,
  done: HookHandlerDoneFunction,
): void {
  const header = request.headers[OWNER_HEADER];
  const ownerId = Array.isArray(header) ? header[0] : header;
  if (!ownerId || ownerId.trim() === "") {
    done(missingOwnerHeaderError());
    return;
  }
  request.ownerId = ownerId;
  done();
}

declare module "fastify" {
  interface FastifyRequest {
    /** Resolved tenant id, set by the tenancy hook on owner-scoped routes. */
    ownerId: string;
  }
}
