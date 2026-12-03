// Monorepo workspace patterns from `package.json` `workspaces` and `pnpm-workspace.yaml`, matched
// against directories with minimatch, plus prefix-guided directory discovery.
import { Minimatch } from "minimatch";
import { parse as parseYaml } from "yaml";
import { joinPath, normalizePath } from "../../lib/fs/path.ts";
import type { ProjectReader } from "../../lib/fs/types.ts";

const IGNORED_DIRS = new Set(["node_modules", ".git", ".sprockt", "dist", "build", ".next", ".nuxt"]);

function normalizePattern(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const negated = trimmed.startsWith("!");
  const body = (negated ? trimmed.slice(1) : trimmed).replace(/^\.\//, "").replace(/\/+$/, "");
  if (!body || body.includes("..")) return undefined;
  return negated ? `!${body}` : body;
}

function rawWorkspaceList(workspaces: unknown): readonly unknown[] {
  if (Array.isArray(workspaces)) return workspaces;
  if (typeof workspaces !== "object" || workspaces === null) return [];
  const packages = (workspaces as { readonly packages?: unknown }).packages;
  return Array.isArray(packages) ? packages : [];
}

/** Extracts workspace patterns from `package.json`'s `workspaces` field (array or `{ packages }`). */
export function parsePackageWorkspaces(workspaces: unknown): string[] {
  return rawWorkspaceList(workspaces).flatMap((item) => {
    const normalized = typeof item === "string" ? normalizePattern(item) : undefined;
    return normalized ? [normalized] : [];
  });
}

/** Extracts `packages:` glob patterns from a `pnpm-workspace.yaml` file. */
export function parsePnpmWorkspaceYaml(text: string | undefined): string[] {
  if (!text) return [];
  try {
    return parsePackageWorkspaces(parseYaml(text));
  } catch {
    return [];
  }
}

const MATCH_OPTIONS = {
  // Fixed so matching never depends on the host: workspace paths are always POSIX.
  platform: "linux",
  // The hand-written expander stopped at 256 alternatives; an imported repository chooses these.
  braceExpandMax: 256,
  nocomment: true,
  nonegate: true,
} as const;

/**
 * minimatch matches each directory segment without backtracking across directories, so a
 * pattern with many `**` stays linear on deep paths, and `partial` mode answers whether a
 * directory could still lead to a match. `undefined` for a pattern minimatch refuses.
 */
function compilePattern(pattern: string, dot: boolean): Minimatch | undefined {
  try {
    return new Minimatch(pattern, { ...MATCH_OPTIONS, dot });
  } catch {
    return undefined;
  }
}

/** A trailing `**` also matches the directory it starts from (`packages/**` takes `packages`). */
function matchesPattern(dir: string, pattern: Minimatch): boolean {
  return pattern.match(dir) || pattern.match(`${dir}/`);
}

/** The one answer both the path list and the filesystem walk use, so they cannot disagree. */
interface WorkspaceMatcher {
  /** Whether `dir` is a workspace package directory. */
  readonly matches: (dir: string) => boolean;
  /** Whether `dir` is a workspace or could lead to one, so a walk should open it. */
  readonly mayLeadTo: (dir: string) => boolean;
}

/**
 * The one directory a pattern names, or `undefined` for a glob. minimatch decides: the pattern is
 * explicit when it compiles to a single path of plain strings that reads exactly like its text with
 * backslash escapes removed. Brace groups (`apps/{web,web}`) and classes (`apps/[a]`) fail that even
 * though minimatch folds them into a plain path; literal parentheses (`apps/docs(site)`) pass.
 */
function explicitPath(body: string, compiled: Minimatch): string | undefined {
  const [parts, ...rest] = compiled.set;
  if (!parts || rest.length > 0 || !parts.every((part) => typeof part === "string")) return undefined;
  const path = parts.join("/");
  return path === body.replace(/\\(.)/g, "$1") ? path : undefined;
}

function workspaceMatcher(patterns: readonly string[]): WorkspaceMatcher | undefined {
  /** Explicit paths, which exclusions do not remove. */
  const literals = new Set<string>();
  const positives: Minimatch[] = [];
  const negatives: Minimatch[] = [];
  for (const raw of patterns) {
    const negated = raw.startsWith("!");
    const body = normalizePattern(negated ? raw.slice(1) : raw);
    if (!body || body.startsWith("!")) continue;
    const compiled = compilePattern(body, negated);
    if (!compiled) continue;
    if (negated) negatives.push(compiled);
    else positives.push(compiled);
    const literal = negated ? undefined : explicitPath(body, compiled);
    if (literal) literals.add(literal);
  }
  if (positives.length === 0) return undefined;
  const explicit = Array.from(literals);
  return {
    matches(dir) {
      if (dir === "" || isIgnoredPath(dir)) return false;
      if (literals.has(dir)) return true;
      if (!positives.some((pattern) => matchesPattern(dir, pattern))) return false;
      return !negatives.some((pattern) => matchesPattern(dir, pattern));
    },
    mayLeadTo: (dir) =>
      positives.some((pattern) => matchesPattern(dir, pattern) || pattern.match(dir, true)) ||
      explicit.some((literal) => literal === dir || literal.startsWith(`${dir}/`)),
  };
}

function isIgnoredPath(dir: string): boolean {
  return dir.split("/").some((segment) => IGNORED_DIRS.has(segment));
}

/** The package directories among `paths` that `matcher` selects; both detectors end here. */
function selectWorkspaceDirs(paths: Iterable<string>, matcher: WorkspaceMatcher): string[] {
  const dirs = new Set<string>();
  for (const rawPath of paths) {
    const path = normalizePath(rawPath);
    if (!path || !path.endsWith("/package.json")) continue;
    const dir = path.slice(0, -"/package.json".length);
    if (matcher.matches(dir)) dirs.add(dir);
  }
  return Array.from(dirs).sort();
}

/** Finds relative directories containing a `package.json` that match workspace patterns. */
export function matchWorkspaceDirs(paths: Iterable<string>, patterns: readonly string[]): string[] {
  const matcher = workspaceMatcher(patterns);
  return matcher ? selectWorkspaceDirs(paths, matcher) : [];
}

/**
 * Lists the `package.json` files in directories the patterns can reach, then selects from them
 * exactly as `matchWorkspaceDirs` does, so both detectors agree on every pattern.
 */
export async function findWorkspaceDirsInFs(
  fs: ProjectReader,
  root: string,
  patterns: readonly string[],
): Promise<string[]> {
  const matcher = workspaceMatcher(patterns);
  if (!matcher) return [];
  const manifests: string[] = [];

  const walk = async (relDir: string): Promise<void> => {
    const entries = await fs.readdir(joinPath(root, relDir));
    if (entries.some((entry) => entry.kind === "file" && entry.name === "package.json")) {
      manifests.push(`${relDir}/package.json`);
    }
    const nextDirs = entries
      .filter((entry) => entry.kind === "directory" && !IGNORED_DIRS.has(entry.name))
      .map((entry) => (relDir ? `${relDir}/${entry.name}` : entry.name))
      .filter((dir) => matcher.mayLeadTo(dir));
    await Promise.all(nextDirs.map((dir) => walk(dir)));
  };

  await walk("");
  return selectWorkspaceDirs(manifests, matcher);
}
