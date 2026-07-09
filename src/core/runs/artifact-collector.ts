import { extname } from "node:path";
import { insertArtifacts } from "../../storage/repositories/artifact-repository.js";
import { newArtifactId } from "../../storage/ids.js";
import type { ArtifactStore } from "../../storage/artifact-store.js";
import type { Db } from "../../storage/db.js";
import type { Artifact, NewArtifact } from "../../storage/schema.js";
import type { Redactor } from "../secrets/redactor.js";

/**
 * Artifact collection (docs/design/data-model.md §3.3, run-lifecycle §3 step 5).
 *
 * Runs on every terminal path (success, failure, cancel, timeout) as a
 * best-effort step. The 100 MB total cap is enforced **before** anything is
 * persisted: on overflow, no bytes and no metadata rows are written, and the
 * caller records a collection error without changing the run's terminal status
 * (§3.4). Provider-agnostic: it consumes a list of candidate files, each with a
 * relative `path` and a lazy `read()`, so both Local and cloud providers feed
 * the same collector.
 */

/** Default total artifact cap per run (§3.4). */
export const DEFAULT_MAX_ARTIFACT_BYTES = 100 * 1024 * 1024;

/** A file offered for collection; `read` is called only after cap checks. */
export interface ArtifactCandidate {
  /** Run-relative destination path under `data/artifacts/<runId>/`. */
  path: string;
  /** Lazily produce the file bytes. */
  read(): Promise<Buffer>;
}

/** Raised when candidates exceed the total cap; nothing is persisted (§3.4). */
export class ArtifactCapExceededError extends Error {
  readonly code = "ARTIFACT_CAP_EXCEEDED";
  constructor(
    readonly totalBytes: number,
    readonly maxBytes: number,
  ) {
    super(`Artifact collection exceeds cap: ${totalBytes} > ${maxBytes} bytes`);
    this.name = "ArtifactCapExceededError";
  }
}

export interface CollectOptions {
  maxBytes?: number;
  now?: () => Date;
  /**
   * When set, text artifacts are redacted before persisting (same "redaction
   * by construction" as logs): an agent that writes a secret value into an
   * output file must not leak it through the artifact store. Binary files are
   * left untouched — see {@link redactTextBytes}.
   */
  redactor?: Redactor;
}

/**
 * Collect `candidates` for `runId`: read all bytes, enforce the total cap, then
 * (only if within cap) write bytes to the store and insert metadata rows in one
 * statement. Returns the inserted {@link Artifact} rows.
 *
 * Throws {@link ArtifactCapExceededError} before persisting anything if the
 * total exceeds the cap. Reading happens up front because the cap is on the
 * *total*; a streaming variant is a future optimisation.
 */
export async function collectArtifacts(
  db: Db,
  store: ArtifactStore,
  runId: string,
  candidates: readonly ArtifactCandidate[],
  options: CollectOptions = {},
): Promise<Artifact[]> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
  const now = options.now ?? (() => new Date());

  if (candidates.length === 0) return [];

  // Read all bytes and tally the total before touching disk or the DB.
  const loaded: { path: string; data: Buffer }[] = [];
  let totalBytes = 0;
  for (const candidate of candidates) {
    const data = redactTextBytes(await candidate.read(), options.redactor);
    totalBytes += data.length;
    if (totalBytes > maxBytes) {
      throw new ArtifactCapExceededError(totalBytes, maxBytes);
    }
    loaded.push({ path: candidate.path, data });
  }

  // Within cap: persist bytes, then metadata rows together.
  const createdAt = now();
  const rows: NewArtifact[] = [];
  for (const { path, data } of loaded) {
    await store.write(runId, path, data);
    rows.push({
      id: newArtifactId(),
      runId,
      path,
      size: data.length,
      contentType: inferContentType(path),
      createdAt,
    });
  }

  return insertArtifacts(db, rows);
}

/** Rejects invalid UTF-8, distinguishing text from binary content. */
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * Redact registered secret values from a file's bytes if — and only if — the
 * bytes are valid UTF-8 text. Content classification is by decodability, not
 * extension, so extensionless files and `changes.patch` are covered too.
 * Binary files (which fail strict decoding) pass through byte-identical: a
 * decode → replace → re-encode round-trip would corrupt them.
 */
function redactTextBytes(data: Buffer, redactor?: Redactor): Buffer {
  if (!redactor || redactor.size === 0) return data;
  let text: string;
  try {
    text = strictUtf8.decode(data);
  } catch {
    return data;
  }
  const redacted = redactor.redact(text);
  return redacted === text ? data : Buffer.from(redacted, "utf8");
}

/** Minimal extension → MIME mapping; unknown extensions fall back to octet-stream. */
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".json": "application/json",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".xml": "application/xml",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".wasm": "application/wasm",
};

/** Infer a content type from a path's extension (§3.3). */
export function inferContentType(path: string): string {
  return (
    CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream"
  );
}
