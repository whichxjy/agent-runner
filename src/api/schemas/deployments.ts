import { z } from "zod";
import { DEPLOYMENT_STATUSES } from "../../storage/schema.js";

/**
 * Request/response schemas for the deployments routes
 * (docs/design/api-design.md §3).
 */

const deploymentStatusSchema = z.enum(DEPLOYMENT_STATUSES);

/**
 * A deploy subpath must stay inside the run's artifact directory: reject
 * absolute paths and any `..` segment lexically, so a caller cannot point a
 * deploy at another run's (another tenant's) artifacts. The deploy executor
 * re-checks the resolved path as defence in depth.
 */
const artifactSubpathSchema = z
  .string()
  .min(1)
  .refine(
    (p) =>
      !p.startsWith("/") &&
      !p.startsWith("\\") &&
      !/^[A-Za-z]:/.test(p) &&
      p.split(/[\\/]/).every((segment) => segment !== ".."),
    {
      message:
        "must be a relative path within the run's artifacts (no `..` segments)",
    },
  );

export const createDeploymentBodySchema = z
  .object({
    runId: z.string().min(1),
    deployTarget: z.string().min(1),
    /**
     * Subpath to deploy within the run's persisted artifacts. `artifactPath`
     * and `workspacePath` are aliases — the whole workspace is persisted under
     * the run's artifact root, so a workspace-relative path is just an artifact
     * subpath. Omit both to deploy the entire root.
     */
    artifactPath: artifactSubpathSchema.optional(),
    workspacePath: artifactSubpathSchema.optional(),
  })
  .refine(
    (b) =>
      b.artifactPath === undefined ||
      b.workspacePath === undefined ||
      b.artifactPath === b.workspacePath,
    {
      message: "artifactPath and workspacePath must match if both are provided",
      path: ["workspacePath"],
    },
  );

export const deploymentIdParamsSchema = z.object({
  id: z.string().min(1),
});

/** `GET /deployments` lists one run's deployments (owner-scoped). */
export const listDeploymentsQuerySchema = z.object({
  runId: z.string().min(1),
});

export const deploymentResponseSchema = z.object({
  id: z.string(),
  runId: z.string(),
  deployTarget: z.string(),
  artifactPath: z.string().nullable(),
  status: deploymentStatusSchema,
  url: z.string().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  /** Adapter progress/log lines, filled in as the deploy executes. */
  logs: z.array(z.string()),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
});

export const deploymentListResponseSchema = z.object({
  deployments: z.array(deploymentResponseSchema),
});
