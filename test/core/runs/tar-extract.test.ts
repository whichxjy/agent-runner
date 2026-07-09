import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { pack } from "tar-stream";
import { extractTarGz } from "../../../src/core/runs/tar-extract.js";
import { ArtifactCapExceededError } from "../../../src/core/runs/artifact-collector.js";

/** Build a gzipped tar from entries, mimicking an in-runtime `tar -czf`. */
async function makeArchive(
  entries: {
    name: string;
    data?: string;
    type?: "file" | "symlink" | "directory";
    linkname?: string;
  }[],
): Promise<Buffer> {
  const tarball = pack();
  for (const entry of entries) {
    if (entry.type === "symlink") {
      tarball.entry({
        name: entry.name,
        type: "symlink",
        linkname: entry.linkname ?? "/etc/passwd",
      });
    } else if (entry.type === "directory") {
      tarball.entry({ name: entry.name, type: "directory" });
    } else {
      tarball.entry({ name: entry.name }, entry.data ?? "");
    }
  }
  tarball.finalize();
  const chunks: Buffer[] = [];
  for await (const chunk of tarball) chunks.push(chunk);
  return gzipSync(Buffer.concat(chunks));
}

describe("extractTarGz", () => {
  it("extracts regular files with normalised workspace-relative paths", async () => {
    const archive = await makeArchive([
      { name: "./index.html", data: "<h1>hi</h1>" },
      { name: "./src/app.ts", data: "export {}" },
      { name: "docs/readme.md", data: "# hi" },
    ]);

    const files = await extractTarGz(archive, { maxBytes: 1024 });

    expect(files.map((f) => f.path).sort()).toEqual([
      "docs/readme.md",
      "index.html",
      "src/app.ts",
    ]);
    expect(files.find((f) => f.path === "index.html")?.data.toString()).toBe(
      "<h1>hi</h1>",
    );
  });

  it("skips directories, symlinks, and traversal-escaping names", async () => {
    const archive = await makeArchive([
      { name: "./safe.txt", data: "ok" },
      { name: "./dir", type: "directory" },
      { name: "./evil-link", type: "symlink", linkname: "/etc/passwd" },
      { name: "../outside.txt", data: "escape" },
      { name: "/abs.txt", data: "absolute" },
    ]);

    const files = await extractTarGz(archive, { maxBytes: 1024 });

    expect(files.map((f) => f.path)).toEqual(["safe.txt"]);
  });

  it("throws ArtifactCapExceededError when the total exceeds the cap", async () => {
    const archive = await makeArchive([
      { name: "a.bin", data: "x".repeat(600) },
      { name: "b.bin", data: "y".repeat(600) },
    ]);

    await expect(extractTarGz(archive, { maxBytes: 1000 })).rejects.toThrow(
      ArtifactCapExceededError,
    );
  });

  it("rejects on a corrupt archive", async () => {
    await expect(
      extractTarGz(Buffer.from("definitely not gzip"), { maxBytes: 1024 }),
    ).rejects.toThrow();
  });
});
