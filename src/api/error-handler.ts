import { hasZodFastifySchemaValidationErrors } from "fastify-type-provider-zod";
import { AppError } from "../core/errors.js";
import { validationError } from "./errors.js";
import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";

/**
 * Global error handler (docs/design/security-and-observability.md §5.1).
 *
 * Maps every failure to the structured envelope
 * `{ error: { code, message, details? } }` — never a bare 500 and never a stack
 * or secret. Precedence:
 *  1. Zod request-validation failures → `VALIDATION_ERROR` (400) with offending
 *     fields (from the type-provider's schema-compilation error).
 *  2. Thrown domain `AppError`s → their own `code`/`httpStatus`/`details`. A
 *     `null` httpStatus (codes that should never reach HTTP) falls back to 500.
 *  3. Anything else → generic `INTERNAL_ERROR` (500) with a safe message; the
 *     original is logged server-side only.
 */

interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

function envelope(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): ErrorEnvelope {
  return { error: { code, message, ...(details ? { details } : {}) } };
}

export function errorHandler(
  error: FastifyError,
  request: FastifyRequest,
  reply: FastifyReply,
): void {
  // 1. Request schema validation (validatorCompiler) failures.
  if (hasZodFastifySchemaValidationErrors(error)) {
    const appError = validationError(error.validation);
    reply
      .status(400)
      .send(envelope(appError.code, appError.message, appError.details));
    return;
  }

  // 2. Typed domain errors.
  if (error instanceof AppError) {
    const status = error.httpStatus ?? 500;
    reply
      .status(status)
      .send(envelope(error.code, error.message, error.details));
    return;
  }

  // 3. Unknown failure — log server-side, return a generic envelope.
  request.log.error(error);
  reply
    .status(500)
    .send(envelope("INTERNAL_ERROR", "An unexpected error occurred."));
}
