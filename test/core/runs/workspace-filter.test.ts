import { describe, expect, it } from "vitest";
import {
  AGENT_TOOLING_DIR,
  DEFAULT_WORKSPACE_EXCLUDES,
  isExcludedDir,
  isExcludedFile,
  toGitPathspecExcludes,
} from "../../../src/core/runs/workspace-filter.js";

describe("workspace-filter", () => {
  describe("isExcludedFile — keeps ordinary source", () => {
    it.each([
      "index.js",
      "src/app/main.ts",
      "README.md",
      "output/index.html",
      "packages/core/src/lib.rs",
    ])("keeps %s", (path) => {
      expect(isExcludedFile(path)).toBe(false);
    });
  });

  describe("isExcludedFile — prunes VCS and dependency trees", () => {
    it.each([
      ".git/config",
      ".git/objects/ab/cdef",
      "node_modules/left-pad/index.js",
      "src/node_modules/x/y.js",
      "dist/bundle.js",
      "target/debug/app",
      "__pycache__/mod.pyc",
      ".venv/bin/python",
    ])("excludes %s", (path) => {
      expect(isExcludedFile(path)).toBe(true);
    });
  });

  describe("isExcludedFile — keeps secrets out of artifacts", () => {
    it.each([
      ".env",
      ".env.local",
      "config/.env.production",
      "deploy.pem",
      "server.key",
      "id_rsa",
      "id_rsa.pub",
      "keystore.p12",
      "credentials.json",
    ])("excludes %s", (path) => {
      expect(isExcludedFile(path)).toBe(true);
    });

    it("keeps a file that merely mentions env", () => {
      expect(isExcludedFile("src/environment.ts")).toBe(false);
      expect(isExcludedFile("docs/env-setup.md")).toBe(false);
    });
  });

  describe("isExcludedDir — walk-time pruning agrees with file filter", () => {
    it("prunes known dirs", () => {
      expect(isExcludedDir(".git")).toBe(true);
      expect(isExcludedDir("node_modules")).toBe(true);
      expect(isExcludedDir("dist")).toBe(true);
    });

    it("does not prune ordinary dirs", () => {
      expect(isExcludedDir("src")).toBe(false);
      expect(isExcludedDir("output")).toBe(false);
    });
  });

  describe("custom exclude sets", () => {
    it("honours a caller-provided set", () => {
      const excludes = { dirs: ["secret"], fileGlobs: ["*.token"] };
      expect(isExcludedFile("secret/x.txt", excludes)).toBe(true);
      expect(isExcludedFile("a/b.token", excludes)).toBe(true);
      expect(isExcludedFile("a/b.ts", excludes)).toBe(false);
      // Defaults are not applied when a custom set is passed.
      expect(isExcludedFile(".git/config", excludes)).toBe(false);
    });
  });

  it("exposes a stable default set", () => {
    expect(DEFAULT_WORKSPACE_EXCLUDES.dirs).toContain(".git");
    expect(DEFAULT_WORKSPACE_EXCLUDES.dirs).toContain("node_modules");
    expect(DEFAULT_WORKSPACE_EXCLUDES.fileGlobs).toContain(".env");
  });

  describe("agent tooling directory", () => {
    it("is excluded so template installs never become artifacts", () => {
      expect(isExcludedDir(AGENT_TOOLING_DIR)).toBe(true);
      expect(
        isExcludedFile(`${AGENT_TOOLING_DIR}/claude-cli/node_modules/x.js`),
      ).toBe(true);
    });
  });

  describe("toGitPathspecExcludes", () => {
    it("renders dirs (any depth) and basename globs as exclude pathspecs", () => {
      const specs = toGitPathspecExcludes({
        dirs: ["node_modules"],
        fileGlobs: [".env", "*.pem"],
      });
      expect(specs).toEqual([
        ":(glob,exclude)**/node_modules/**",
        ":(glob,exclude)**/.env",
        ":(glob,exclude)**/*.pem",
      ]);
    });

    it("covers the full default exclude set by default", () => {
      const specs = toGitPathspecExcludes();
      expect(specs).toContain(":(glob,exclude)**/node_modules/**");
      expect(specs).toContain(`:(glob,exclude)**/${AGENT_TOOLING_DIR}/**`);
      expect(specs).toHaveLength(
        DEFAULT_WORKSPACE_EXCLUDES.dirs.length +
          DEFAULT_WORKSPACE_EXCLUDES.fileGlobs.length,
      );
    });
  });
});
