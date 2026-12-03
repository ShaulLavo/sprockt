// Monorepo workspace patterns from `package.json` `workspaces` and `pnpm-workspace.yaml`, matched
// against directories with minimatch, plus prefix-guided directory discovery.
import { Minimatch, unescape } from "minimatch";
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

interface CompiledWorkspacePatterns {
  /** Explicit paths, which exclusions do not remove. */
  readonly literals: ReadonlySet<string>;
  readonly positives: readonly Minimatch[];
  readonly negatives: readonly Minimatch[];
}

function compileWorkspacePatterns(patterns: readonly string[]): CompiledWorkspacePatterns {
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
    if (!negated && !compiled.hasMagic()) literals.add(unescape(body));
  }
  return { literals, positives, negatives };
}

function matchesCompiled(dir: string, compiled: CompiledWorkspacePatterns): boolean {
  if (dir === "") return false;
  if (compiled.literals.has(dir)) return true;
  if (!compiled.positives.some((pattern) => matchesPattern(dir, pattern))) return false;
  return !compiled.negatives.some((pattern) => matchesPattern(dir, pattern));
}

function isIgnoredPath(dir: string): boolean {
  return dir.split("/").some((segment) => IGNORED_DIRS.has(segment));
}

/** Finds relative directories containing a `package.json` that match workspace patterns. */
export function matchWorkspaceDirs(paths: Iterable<string>, patterns: readonly string[]): string[] {
  if (patterns.length === 0) return [];
  const compiled = compileWorkspacePatterns(patterns);
  if (compiled.positives.length === 0) return [];
  const dirs = new Set<string>();
  for (const rawPath of paths) {
    const path = normalizePath(rawPath);
    if (!path || !path.endsWith("/package.json")) continue;
    const dir = path.slice(0, -"/package.json".length);
    if (!dir || isIgnoredPath(dir)) continue;
    if (matchesCompiled(dir, compiled)) dirs.add(dir);
  }
  return Array.from(dirs).sort();
}

/** Walks only directories reachable by positive workspace patterns (honoring explicit paths at any depth). */
export async function findWorkspaceDirsInFs(
  fs: ProjectReader,
  root: string,
  patterns: readonly string[],
): Promise<string[]> {
  if (patterns.length === 0) return [];
  const compiled = compileWorkspacePatterns(patterns);
  if (compiled.positives.length === 0) return [];
  const found = new Set<string>();
  const worthVisiting = (child: readonly string[]) => {
    const dir = child.join("/");
    return compiled.positives.some((pattern) => matchesPattern(dir, pattern) || pattern.match(dir, true));
  };

  async function walk(segments: readonly string[]): Promise<void> {
    const relDir = segments.join("/");
    const entries = await fs.readdir(joinPath(root, relDir));
    const hasPkg = entries.some((entry) => entry.kind === "file" && entry.name === "package.json");
    if (hasPkg && matchesCompiled(relDir, compiled)) found.add(relDir);
    const nextDirs = entries
      .filter((entry) => entry.kind === "directory" && !IGNORED_DIRS.has(entry.name))
      .map((entry) => segments.concat(entry.name))
      .filter(worthVisiting);
    await Promise.all(nextDirs.map((child) => walk(child)));
  }

  await walk([]);
  return Array.from(found).sort();
}
