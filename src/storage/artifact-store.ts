import { createReadStream } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ReadStream } from "node:fs";

/**
 * Artifact byte store on the filesystem (docs/design/data-model.md §1, §3.3).
 *
 * Bytes live at `<dataDir>/artifacts/<runId>/<path>`; the database holds only
 * metadata. This is the minimal read/write/stream surface Phase 1 needs; the
 * collector's 100 MB cap and the deploy adapter build on it in later phases.
 *
 * Every `path` is a caller-supplied relative path, so each operation resolves
 * it against the run root and rejects anything that escapes that root
 * (traversal defence, §6.1 isolation).
 */

export const ARTIFACTS_DIRNAME = "artifacts";

export interface ArtifactStore {
  /** Absolute directory holding a run's artifact bytes. */
  runDir(runId: string): string;
  /** Write bytes for a run-relative path, creating parent directories. */
  write(runId: string, path: string, data: Buffer | string): Promise<void>;
  /** Open a read stream for a run-relative path (for `sendFile`/ranged reads). */
  createReadStream(runId: string, path: string): ReadStream;
  /** Size in bytes, or `undefined` if the file does not exist. */
  size(runId: string, path: string): Promise<number | undefined>;
}

/** Resolve a run-relative path to an absolute path, rejecting traversal. */
function resolveWithinRoot(root: string, path: string): string {
  if (isAbsolute(path)) {
    throw new Error(`artifact path must be relative: ${path}`);
  }
  const resolved = resolve(root, path);
  const rel = relative(root, resolved);
  if (rel === "" || rel.startsWith("..") || rel.startsWith(`..${sep}`)) {
    throw new Error(`artifact path escapes run directory: ${path}`);
  }
  return resolved;
}

/** Build an artifact store rooted at `<dataDir>/artifacts`. */
export function createArtifactStore(dataDir: string): ArtifactStore {
  const artifactsRoot = join(dataDir, ARTIFACTS_DIRNAME);

  function runDir(runId: string): string {
    return join(artifactsRoot, runId);
  }

  return {
    runDir,

    async write(runId, path, data): Promise<void> {
      const target = resolveWithinRoot(runDir(runId), path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, data);
    },

    createReadStream(runId, path): ReadStream {
      const target = resolveWithinRoot(runDir(runId), path);
      return createReadStream(target);
    },

    async size(runId, path): Promise<number | undefined> {
      const target = resolveWithinRoot(runDir(runId), path);
      try {
        const s = await stat(target);
        return s.size;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return undefined;
        }
        throw err;
      }
    },
  };
}
