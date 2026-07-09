import { AppError } from "../core/errors.js";
import type { FastifySchemaValidationError } from "fastify";

/**
 * API-edge errors that have no domain `AppError` subclass because they only
 * arise at the HTTP boundary (security §5.2): the tenancy hook produces
 * `MISSING_OWNER_HEADER`, and request validation produces `VALIDATION_ERROR`.
 * Both are constructed here as plain `AppError`s so the single global error
 * handler can serialise them exactly like every domain error.
 */

/** `401` — the `X-Owner-Id` header was absent. */
export function missingOwnerHeaderError(): AppError {
  return new AppError(
    "MISSING_OWNER_HEADER",
    "The X-Owner-Id header is required.",
    401,
  );
}

/**
 * `400` — request body/params/query failed schema validation. The offending
 * fields are surfaced in `details.issues` (path + message), never the raw
 * values, so nothing sensitive leaks into the response.
 */
export function validationError(
  validation: FastifySchemaValidationError[],
): AppError {
  const issues = validation.map((issue) => ({
    path: issue.instancePath.replace(/^\//, "").replace(/\//g, "."),
    message: issue.message ?? "Invalid value.",
  }));
  return new AppError("VALIDATION_ERROR", "Request validation failed.", 400, {
    issues,
  });
}
