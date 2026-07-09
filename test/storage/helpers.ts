import { createDatabase } from "../../src/storage/db.js";
import type { Handle } from "../../src/storage/db.js";
import { applyMigrations } from "../../src/storage/migrate.js";
import type { NewRun } from "../../src/storage/schema.js";
import { newRunId } from "../../src/storage/ids.js";

/** Open an in-memory database with all migrations applied. */
export function migratedDatabase(): Handle {
  const handle = createDatabase(":memory:");
  applyMigrations(handle.db);
  return handle;
}

/** Build a valid `runs` insert row, overridable per field. */
export function makeRun(overrides: Partial<NewRun> = {}): NewRun {
  return {
    id: newRunId(),
    ownerId: "owner-a",
    status: "queued",
    sourceRepoUrl: "https://example.com/repo.git",
    sourceRef: null,
    agentType: "stub",
    prompt: "do the thing",
    provider: "local",
    envJson: {},
    secretRefsJson: [],
    timeoutSeconds: 3600,
    artifactPathsJson: null,
    idempotencyKey: null,
    idempotencyPayloadHash: null,
    deadlineAt: null,
    runtimeRefJson: null,
    errorCode: null,
    errorMessage: null,
    createdAt: new Date(),
    startedAt: null,
    finishedAt: null,
    ...overrides,
  };
}
