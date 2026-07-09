/**
 * Typed domain errors (docs/design/security-and-observability.md §5).
 *
 * Every domain failure is an {@link AppError} carrying a stable machine code, an
 * HTTP status, and optional structured `details`. The API layer's global error
 * handler (Phase 5) maps any thrown `AppError` to the response envelope; an
 * unknown throw becomes a generic `INTERNAL_ERROR` with no stack/secret leak.
 *
 * Some codes never travel over HTTP (e.g. `SECRET_NOT_FOUND` is resolved inside
 * the async pipeline and fails the run instead, §2.1); their `httpStatus` is
 * `null`. Keeping them here still gives the worker one typed error vocabulary.
 */

/** The stable error codes (security §5.2 catalogue). */
export type ErrorCode =
  | "MISSING_OWNER_HEADER"
  | "VALIDATION_ERROR"
  | "RUN_NOT_FOUND"
  | "ARTIFACT_NOT_FOUND"
  | "DEPLOYMENT_NOT_FOUND"
  | "INVALID_STATE"
  | "IDEMPOTENCY_KEY_CONFLICT"
  | "SECRET_NOT_FOUND"
  | "PROVIDER_NOT_CONFIGURED"
  | "PROVIDER_AUTH_FAILED"
  | "PROVIDER_UNREACHABLE"
  | "PROVIDER_ERROR"
  | "DEPLOY_NOT_CONFIGURED"
  | "DEPLOY_ERROR"
  | "INTERNAL_ERROR";

/** Base class for all typed domain errors. */
export class AppError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    /** HTTP status, or `null` for errors that never travel over HTTP (§2.1). */
    readonly httpStatus: number | null,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** `404` — run absent or owned by another tenant (§1: non-existence over 403). */
export class RunNotFoundError extends AppError {
  constructor(runId?: string) {
    super(
      "RUN_NOT_FOUND",
      "Run not found.",
      404,
      runId ? { runId } : undefined,
    );
  }
}

/** `404` — deployment absent or cross-tenant. */
export class DeploymentNotFoundError extends AppError {
  constructor(deploymentId?: string) {
    super(
      "DEPLOYMENT_NOT_FOUND",
      "Deployment not found.",
      404,
      deploymentId ? { deploymentId } : undefined,
    );
  }
}

/** `404` — artifact path not found for the run. */
export class ArtifactNotFoundError extends AppError {
  constructor(path?: string) {
    super(
      "ARTIFACT_NOT_FOUND",
      "Artifact not found.",
      404,
      path ? { path } : undefined,
    );
  }
}

/** `409` — operation not allowed from the current state. */
export class InvalidStateError extends AppError {
  constructor(from: string, to?: string) {
    super(
      "INVALID_STATE",
      to
        ? `Invalid state transition: ${from} -> ${to}.`
        : `Operation not allowed from state: ${from}.`,
      409,
      to ? { from, to } : { status: from },
    );
  }
}

/** `409` — same idempotency key replayed with a different payload (§3). */
export class IdempotencyKeyConflictError extends AppError {
  constructor() {
    super(
      "IDEMPOTENCY_KEY_CONFLICT",
      "Idempotency key was already used with a different payload.",
      409,
    );
  }
}

/** `400` — provider unknown or disabled. */
export class ProviderNotConfiguredError extends AppError {
  constructor(provider?: string) {
    super(
      "PROVIDER_NOT_CONFIGURED",
      "Provider is not configured.",
      400,
      provider ? { provider } : undefined,
    );
  }
}

/**
 * Referenced secret missing from the environment (§2.1). Resolved inside the
 * async pipeline, so it fails the run rather than returning over HTTP —
 * `httpStatus` is `null`.
 */
export class SecretNotFoundError extends AppError {
  constructor(readonly reference: string) {
    super(
      "SECRET_NOT_FOUND",
      `Referenced secret not found in environment: ${reference}`,
      null,
      { reference },
    );
  }
}

/** `502` — provider rejected credentials (`/providers/test`). */
export class ProviderAuthFailedError extends AppError {
  constructor(
    message = "Provider rejected the credentials.",
    provider?: string,
  ) {
    super(
      "PROVIDER_AUTH_FAILED",
      message,
      502,
      provider ? { provider } : undefined,
    );
  }
}

/** `502` — provider network/timeout failure. */
export class ProviderUnreachableError extends AppError {
  constructor(message = "Provider is unreachable.", provider?: string) {
    super(
      "PROVIDER_UNREACHABLE",
      message,
      502,
      provider ? { provider } : undefined,
    );
  }
}

/** `502` — other provider I/O failure during a run. */
export class ProviderError extends AppError {
  constructor(message = "Provider I/O failure.", provider?: string) {
    super("PROVIDER_ERROR", message, 502, provider ? { provider } : undefined);
  }
}

/** `400` — deploy target unknown or disabled. */
export class DeployNotConfiguredError extends AppError {
  constructor(target?: string) {
    super(
      "DEPLOY_NOT_CONFIGURED",
      "Deploy target is not configured.",
      400,
      target ? { target } : undefined,
    );
  }
}

/**
 * Deploy adapter I/O failure. Runs inside the async deploy task, so it fails the
 * deployment record rather than returning over HTTP — `httpStatus` is `null`.
 */
export class DeployError extends AppError {
  constructor(message = "Deploy failed.", target?: string) {
    super("DEPLOY_ERROR", message, null, target ? { target } : undefined);
  }
}
