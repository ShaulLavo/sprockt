// Monorepo workspace patterns from `package.json` `workspaces` and `pnpm-workspace.yaml`, matched
// against directories with picomatch, plus prefix-guided directory discovery.
import picomatch from "picomatch/posix";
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

/**
 * One `/`-separated part of a pattern. A brace group may hold slashes (`{apps/web,libs}`), so a
 * part can cover up to `span` directory segments.
 */
interface PatternPart {
  readonly globstar: boolean;
  readonly span: number;
  readonly test: (path: string) => boolean;
}

/**
 * Parts are matched one directory segment at a time instead of handing the whole path to one
 * regular expression: picomatch's regex for several `**` backtracks exponentially in V8 on a deep
 * path that almost matches, and an imported repository chooses both the patterns and the paths.
 */
interface CompiledPattern {
  readonly parts: readonly PatternPart[];
  readonly maxDepth: number;
}

const GLOBSTAR: PatternPart = { globstar: true, span: Number.POSITIVE_INFINITY, test: () => true };

function compilePart(part: string, dot: boolean): PatternPart {
  if (part === "**") return GLOBSTAR;
  const span = part.includes("**") ? Number.POSITIVE_INFINITY : part.split("/").length;
  return { globstar: false, span, test: picomatch(part, { dot }) };
}

/** `undefined` for a pattern picomatch refuses. `dot` lets wildcards match hidden segments. */
function compilePattern(pattern: string, dot: boolean): CompiledPattern | undefined {
  try {
    const raw = (picomatch.scan(pattern, { parts: true }).parts ?? []).filter((part) => part !== "");
    const parts = raw
      .filter((part, index) => part !== "**" || raw[index - 1] !== "**")
      .map((part) => compilePart(part, dot));
    if (parts.length === 0) return undefined;
    const maxDepth = parts.reduce((sum, part) => sum + part.span, 0);
    return { parts, maxDepth };
  } catch {
    return undefined;
  }
}

/**
 * `reach[p][i]` is 1 when the first `p` parts match the first `i` segments. Each step only looks
 * at a bounded window, so the work is linear in the path depth.
 */
function reachable(segments: readonly string[], pattern: CompiledPattern, dot: boolean): Uint8Array[] {
  const { parts } = pattern;
  const reach = Array.from({ length: parts.length + 1 }, () => new Uint8Array(segments.length + 1));
  reach[0]![0] = 1;
  parts.forEach((part, p) => advance(segments, part, reach[p]!, reach[p + 1]!, dot));
  return reach;
}

function advance(
  segments: readonly string[],
  part: PatternPart,
  from: Uint8Array,
  to: Uint8Array,
  dot: boolean,
): void {
  for (let i = 0; i <= segments.length; i += 1) {
    if (part.globstar) {
      const absorbs = i > 0 && to[i - 1] === 1 && (dot || !segments[i - 1]!.startsWith("."));
      if (from[i] === 1 || absorbs) to[i] = 1;
      continue;
    }
    if (from[i] === 1) advancePart(segments, part, i, to);
  }
}

function advancePart(segments: readonly string[], part: PatternPart, start: number, to: Uint8Array): void {
  const longest = Math.min(part.span, segments.length - start);
  for (let length = 1; length <= longest; length += 1) {
    if (part.test(segments.slice(start, start + length).join("/"))) to[start + length] = 1;
  }
}

function matchesPattern(segments: readonly string[], pattern: CompiledPattern, dot: boolean): boolean {
  if (segments.length > pattern.maxDepth) return false;
  return reachable(segments, pattern, dot)[pattern.parts.length]![segments.length] === 1;
}

/** True when some path below `prefix` could still match `pattern`. */
function canMatchDescendant(prefix: readonly string[], pattern: CompiledPattern): boolean {
  if (prefix.length >= pattern.maxDepth) return false;
  const reach = reachable(prefix, pattern, false);
  return pattern.parts.some((part, p) =>
    reach[p]!.some((hit, i) => hit === 1 && (i === prefix.length || spansPast(part, prefix.length - i))),
  );
}

/** A brace part reached `consumed` segments before the end may still be partway through. */
function spansPast(part: PatternPart, consumed: number): boolean {
  return !part.globstar && part.span > consumed;
}

interface CompiledWorkspacePatterns {
  /** Explicit paths, which exclusions do not remove. */
  readonly literals: ReadonlySet<string>;
  readonly positives: readonly CompiledPattern[];
  readonly negatives: readonly CompiledPattern[];
}

function compileWorkspacePatterns(patterns: readonly string[]): CompiledWorkspacePatterns {
  const literals = new Set<string>();
  const positives: CompiledPattern[] = [];
  const negatives: CompiledPattern[] = [];
  for (const raw of patterns) {
    const negated = raw.startsWith("!");
    const body = normalizePattern(negated ? raw.slice(1) : raw);
    if (!body || body.startsWith("!")) continue;
    const compiled = compilePattern(body, negated);
    if (!compiled) continue;
    if (negated) negatives.push(compiled);
    else positives.push(compiled);
    if (!negated && !picomatch.scan(body).isGlob) literals.add(body.replace(/\\(.)/g, "$1"));
  }
  return { literals, positives, negatives };
}

function matchesCompiled(dirSegments: readonly string[], compiled: CompiledWorkspacePatterns): boolean {
  if (dirSegments.length === 0) return false;
  if (compiled.literals.has(dirSegments.join("/"))) return true;
  const included = compiled.positives.some((pattern) => matchesPattern(dirSegments, pattern, false));
  if (!included) return false;
  return !compiled.negatives.some((pattern) => matchesPattern(dirSegments, pattern, true));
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
    if (matchesCompiled(dir.split("/"), compiled)) dirs.add(dir);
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
  const worthVisiting = (child: readonly string[]) =>
    compiled.positives.some(
      (pattern) => matchesPattern(child, pattern, false) || canMatchDescendant(child, pattern),
    );

  async function walk(segments: readonly string[]): Promise<void> {
    const relDir = segments.join("/");
    const entries = await fs.readdir(joinPath(root, relDir));
    const hasPkg = entries.some((entry) => entry.kind === "file" && entry.name === "package.json");
    if (segments.length > 0 && hasPkg && matchesCompiled(segments, compiled)) found.add(relDir);
    const nextDirs = entries
      .filter((entry) => entry.kind === "directory" && !IGNORED_DIRS.has(entry.name))
      .map((entry) => segments.concat(entry.name))
      .filter(worthVisiting);
    await Promise.all(nextDirs.map((child) => walk(child)));
  }

  await walk([]);
  return Array.from(found).sort();
}
