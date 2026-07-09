/**
 * Workspace artifact filtering (docs/design/run-lifecycle.md §3.4).
 *
 * When a run does not pin explicit `artifactPaths`, the whole workspace is
 * collected as the run's artifact — for an agent the meaningful output is
 * the *modified repo tree*, not a hand-picked `output/` directory. That makes a
 * filter mandatory: we must never sweep VCS metadata, dependency caches, or —
 * critically — secret material into persisted artifacts (§6.2 secrets
 * boundary).
 *
 * The rules operate on POSIX-style, workspace-relative paths (the shape both
 * `LocalProvider` and `DaytonaProvider` emit). Two rule kinds:
 *
 * - **Directory prefixes** — any path *inside* one of these directories at any
 *   depth is excluded (`.git`, `node_modules`, …). Providers also consult
 *   {@link isExcludedDir} during directory walks to prune whole subtrees before
 *   descending, so a huge `node_modules` is never even enumerated.
 * - **File-name globs** — matched against the *basename* only, so a rule like
 *   `.env.*` catches `config/.env.local`. Kept intentionally small and
 *   security-focused (dotenv files, private keys, keystores).
 */

/**
 * Run-infrastructure directory inside the workspace. Agent templates install
 * their tooling under this prefix (see `config/agent-templates.ts`) so the
 * cloned repo itself stays pristine; it is infrastructure, never agent output,
 * so it must not appear in artifacts or in the changes.patch diff.
 */
export const AGENT_TOOLING_DIR = ".agent-runner";

/** Directory names whose entire subtree is excluded from artifact collection. */
export const DEFAULT_EXCLUDED_DIRS: readonly string[] = [
  AGENT_TOOLING_DIR,
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  ".cache",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  "dist",
  "build",
  "target",
  ".gradle",
  ".idea",
  ".vscode",
];

/**
 * Secret-bearing file-name patterns, matched against the basename. These keep
 * credentials out of persisted artifacts even when the agent leaves them in the
 * workspace root. Supports `*` (any run of chars) and `?` (single char).
 */
export const DEFAULT_EXCLUDED_FILE_GLOBS: readonly string[] = [
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "*.pfx",
  "*.p12",
  "id_rsa",
  "id_rsa.*",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "*.keystore",
  "credentials.json",
  ".npmrc",
  ".netrc",
];

/** The default exclude set used when a run does not pin explicit paths. */
export const DEFAULT_WORKSPACE_EXCLUDES: WorkspaceExcludes = {
  dirs: DEFAULT_EXCLUDED_DIRS,
  fileGlobs: DEFAULT_EXCLUDED_FILE_GLOBS,
};

export interface WorkspaceExcludes {
  /** Directory names to prune at any depth. */
  readonly dirs: readonly string[];
  /** File-name globs matched against the basename. */
  readonly fileGlobs: readonly string[];
}

/** Split a POSIX-relative path into non-empty segments. */
function segments(path: string): string[] {
  return path.split("/").filter((s) => s.length > 0);
}

/**
 * True if `name` is an excluded directory. Providers call this during a walk to
 * prune a subtree *before* descending, so excluded trees are never enumerated.
 */
export function isExcludedDir(
  name: string,
  excludes: WorkspaceExcludes = DEFAULT_WORKSPACE_EXCLUDES,
): boolean {
  return excludes.dirs.includes(name);
}

/** Compile a single glob (`*`, `?`) into an anchored regexp over a basename. */
function globToRegExp(glob: string): RegExp {
  let out = "^";
  for (const ch of glob) {
    if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${out}$`);
}

/**
 * True if a workspace-relative file `path` should be excluded from artifact
 * collection: any segment is an excluded directory, or the basename matches a
 * secret glob. This is the authoritative post-walk filter; {@link isExcludedDir}
 * is only a walk-time optimisation that must agree with it.
 */
export function isExcludedFile(
  path: string,
  excludes: WorkspaceExcludes = DEFAULT_WORKSPACE_EXCLUDES,
): boolean {
  const parts = segments(path);
  if (parts.length === 0) return false;
  // Any ancestor directory in the exclude set removes the file.
  for (let i = 0; i < parts.length - 1; i++) {
    if (excludes.dirs.includes(parts[i]!)) return true;
  }
  const base = parts[parts.length - 1]!;
  return excludes.fileGlobs.some((glob) => globToRegExp(glob).test(base));
}

/**
 * Render the exclude set as git pathspecs, so the changes.patch diff obeys the
 * same rules as artifact collection: excluded directories (at any depth) and
 * secret basenames never enter the patch. `:(glob)` gives `**` gitignore-style
 * semantics; a leading `**` segment also matches at the workspace root.
 */
export function toGitPathspecExcludes(
  excludes: WorkspaceExcludes = DEFAULT_WORKSPACE_EXCLUDES,
): string[] {
  return [
    ...excludes.dirs.map((dir) => `:(glob,exclude)**/${dir}/**`),
    ...excludes.fileGlobs.map((glob) => `:(glob,exclude)**/${glob}`),
  ];
}
