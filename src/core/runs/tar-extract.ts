import { createGunzip } from "node:zlib";
import { posix } from "node:path";
import { Readable } from "node:stream";
import { extract } from "tar-stream";
import { ArtifactCapExceededError } from "./artifact-collector.js";

/**
 * In-memory extraction of a gzipped tar produced by a provider's
 * `downloadWorkspaceTar` (bulk artifact collection). Yields regular files
 * only — directories, symlinks, and device entries are skipped, so a symlink
 * left by an agent can never smuggle content from outside the workspace into
 * the artifact set.
 *
 * The total-size cap is enforced *during* extraction (not after), so an
 * oversized workspace — or a gzip bomb — aborts with
 * {@link ArtifactCapExceededError} before the decompressed bytes accumulate
 * past the cap, mirroring the collector's persist-nothing-on-overflow
 * contract (run-lifecycle §3.4).
 */

export interface ExtractedFile {
  /** Normalised workspace-relative path (no leading `./`). */
  path: string;
  data: Buffer;
}

/**
 * Normalise a tar entry name to a workspace-relative path. Returns `undefined`
 * for names that should be skipped: the workspace root itself, or anything
 * that escapes it (absolute or `..`-traversing names — defence in depth; the
 * artifact store re-checks on write).
 */
function normalizeEntryName(name: string): string | undefined {
  const normalized = posix.normalize(name);
  if (
    normalized === "." ||
    normalized === "/" ||
    normalized.startsWith("/") ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    return undefined;
  }
  return normalized;
}

/** Extract all regular files from a gzipped tar, enforcing `maxBytes` total. */
export async function extractTarGz(
  archive: Buffer,
  options: { maxBytes: number },
): Promise<ExtractedFile[]> {
  const files: ExtractedFile[] = [];
  let totalBytes = 0;

  const extractor = extract();
  const done = new Promise<void>((resolve, reject) => {
    extractor.on("entry", (header, stream, next) => {
      const path =
        header.type === "file" ? normalizeEntryName(header.name) : undefined;
      if (!path) {
        stream.resume(); // drain and skip
        stream.on("end", next);
        return;
      }
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > options.maxBytes) {
          extractor.destroy(
            new ArtifactCapExceededError(totalBytes, options.maxBytes),
          );
          return;
        }
        chunks.push(chunk);
      });
      stream.on("end", () => {
        files.push({ path, data: Buffer.concat(chunks) });
        next();
      });
      stream.on("error", reject);
    });
    extractor.on("finish", resolve);
    extractor.on("error", reject);
  });

  // Streaming gunzip (not gunzipSync) so the cap check above runs while the
  // archive decompresses — the whole decompressed payload never has to fit in
  // memory before being rejected.
  const gunzip = createGunzip();
  gunzip.on("error", (err) => extractor.destroy(err));
  Readable.from(archive).pipe(gunzip).pipe(extractor);
  await done;
  return files;
}
