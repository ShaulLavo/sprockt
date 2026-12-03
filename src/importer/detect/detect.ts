import { LOCKS } from "package-manager-detector/constants";
import { joinPath, normalizePath } from "../../lib/fs/path.ts";
import type { ProjectReader } from "../../lib/fs/types.ts";
import { decodeUtf8 } from "../../lib/bytes.ts";
import {
  findWorkspaceDirsInFs,
  matchWorkspaceDirs,
  parsePackageWorkspaces,
  parsePnpmWorkspaceYaml,
} from "./workspaces.ts";

export type PackageManager = "bun" | "npm" | "pnpm" | "yarn";
const PACKAGE_MANAGERS: ReadonlySet<string> = new Set<PackageManager>(["bun", "npm", "pnpm", "yarn"]);

export type FrameworkId =
  | "next"
  | "nuxt"
  | "astro"
  | "sveltekit"
  | "react-router"
  | "remix"
  | "vite"
  | "hono"
  | "bun-serve";

export interface Command {
  readonly command: string;
  readonly args: readonly string[];
}

export interface ProjectDetection {
  /** `true` when the root has a `package.json`. */
  readonly hasPackageJson: boolean;
  /** The package manager the lockfile belongs to, `undefined` without a lockfile. */
  readonly packageManager: PackageManager | undefined;
  /** The root file that named the package manager (a lockfile, or `pnpm-workspace.yaml`). */
  readonly lockfile: string | undefined;
  readonly framework: FrameworkId | undefined;
  /** Always `bun install` when there is a `package.json`: Sprockt runs Bun, which reads the other lockfiles. */
  readonly install: Command | undefined;
  /** The `package.json` script used, when one was. */
  readonly devScript: string | undefined;
  readonly dev: Command | undefined;
  /** The port the dev server is expected to listen on, when it can be known. */
  readonly port: number | undefined;
}

/** Root-level project files, as a workspace snapshot or a filesystem read provides them. */
export interface ProjectFiles {
  /** Paths relative to the project root. Only top-level names and a few entry files matter. */
  readonly paths: Iterable<string>;
  /** UTF-8 text of a file, `undefined` when missing or not text. */
  read(path: string): string | undefined;
}

/**
 * package-manager-detector's lockfile table in its precedence order, narrowed to the managers Bun
 * can install for. Its `pnpm-workspace.yaml` entry is a workspace file, not a lockfile, so it only
 * counts when no lockfile is present.
 */
const PNPM_WORKSPACE = "pnpm-workspace.yaml";
const LOCKFILES = Object.entries(LOCKS)
  .filter((entry): entry is [string, PackageManager] => PACKAGE_MANAGERS.has(entry[1]))
  .toSorted(([a], [b]) => Number(a === PNPM_WORKSPACE) - Number(b === PNPM_WORKSPACE));

const DEV_SCRIPTS = ["dev", "start", "serve"] as const;

/** Dependency that identifies each framework, most specific first (Remix and SvelteKit also depend on Vite). */
const FRAMEWORK_DEPS: readonly (readonly [string, FrameworkId])[] = [
  ["next", "next"],
  ["nuxt", "nuxt"],
  ["astro", "astro"],
  ["@sveltejs/kit", "sveltekit"],
  ["@react-router/dev", "react-router"],
  ["@remix-run/dev", "remix"],
  ["vite", "vite"],
  ["hono", "hono"],
];

/** CLI names at the start of a dev script, for projects whose framework is only visible there. */
const FRAMEWORK_BINS: Readonly<Record<string, FrameworkId>> = {
  next: "next",
  nuxt: "nuxt",
  nuxi: "nuxt",
  astro: "astro",
  "react-router": "react-router",
  remix: "remix",
  vite: "vite",
};

const DEFAULT_PORTS: Readonly<Record<FrameworkId, number>> = {
  next: 3000,
  nuxt: 3000,
  astro: 4321,
  sveltekit: 5173,
  "react-router": 5173,
  remix: 5173,
  vite: 5173,
  hono: 3000,
  "bun-serve": 3000,
};

/** How to start each framework's dev server when `package.json` has no dev script. */
const DEFAULT_DEV: Readonly<Record<Exclude<FrameworkId, "hono" | "bun-serve">, readonly string[]>> = {
  next: ["next", "dev"],
  nuxt: ["nuxi", "dev"],
  astro: ["astro", "dev"],
  sveltekit: ["vite", "dev"],
  "react-router": ["react-router", "dev"],
  remix: ["remix", "vite:dev"],
  vite: ["vite"],
};

const VITE_CONFIGS = ["vite.config.ts", "vite.config.js", "vite.config.mts", "vite.config.mjs"];
const SERVER_ENTRIES = [
  "index.ts",
  "server.ts",
  "src/index.ts",
  "src/server.ts",
  "index.js",
  "server.js",
  "src/index.js",
  "src/server.js",
  "index.tsx",
  "src/index.tsx",
];

export interface WorkspaceTarget {
  /** Stable id: `<script>`, `entry:<path>`, `framework:<id>`, or `<dir>:<script>`. */
  readonly id: string;
  /** Package display name (from `package.json` `name`, its relative directory, or `"root"`). */
  readonly name: string;
  /** Relative package directory (`""` for root, e.g. `"apps/web"`). */
  readonly dir: string;
  /** The `package.json` script name (`"dev"`, `"start"`, `"serve"`), or `undefined` for entry/default targets. */
  readonly script: string | undefined;
  /** Short human-readable action label (script name, entry filename, or framework tool). */
  readonly action: string;
  /** True for a bare server entry (`bun server.ts`) that needs auto-restart on edit. */
  readonly bareEntry: boolean;
  readonly framework: FrameworkId | undefined;
  readonly port: number | undefined;
  readonly command: Command;
}

export interface ProjectTargetsDetection {
  readonly detection: ProjectDetection;
  readonly targets: readonly WorkspaceTarget[];
  /** The id of the target that matches `detection.dev` (the default Start/import target). */
  readonly defaultTargetId: string | undefined;
}

interface PackageJson {
  readonly name?: string;
  readonly scripts?: Readonly<Record<string, string>>;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly workspaces?: unknown;
  readonly module?: string;
  readonly main?: string;
}

function scopedFiles(files: ProjectFiles, dir: string): ProjectFiles {
  if (!dir) return files;
  const prefix = `${dir}/`;
  const scopedPaths: string[] = [];
  for (const path of files.paths) {
    if (path.startsWith(prefix)) scopedPaths.push(path.slice(prefix.length));
  }
  return {
    paths: scopedPaths,
    read: (path) => files.read(`${prefix}${path}`),
  };
}

function packageLabel(pkg: PackageJson | undefined, dir: string): string {
  if (typeof pkg?.name === "string" && pkg.name.trim()) return pkg.name.trim();
  return dir || "root";
}

function packageTargets(dir: string, pkg: PackageJson | undefined, files: ProjectFiles): WorkspaceTarget[] {
  const scripts = pkg?.scripts;
  if (!scripts) return [];
  const label = packageLabel(pkg, dir);
  const localFiles = scopedFiles(files, dir);
  const targets: WorkspaceTarget[] = [];
  for (const script of DEV_SCRIPTS) {
    const scriptText = scripts[script];
    if (typeof scriptText !== "string" || !scriptText.trim()) continue;
    const framework = frameworkFromDeps(pkg) ?? frameworkFromScript(scriptText);
    const port = detectPort(scriptText, framework, localFiles, undefined);
    const command: Command = dir
      ? { command: "bun", args: ["run", "--cwd", dir, script] }
      : { command: "bun", args: ["run", script] };
    targets.push({
      id: dir ? `${dir}:${script}` : script,
      name: label,
      dir,
      script,
      action: script,
      bareEntry: false,
      framework,
      port,
      command,
    });
  }
  return targets;
}

function targetPriority(target: WorkspaceTarget): number {
  let score = 0;
  if (target.script === "dev") score += 100;
  else if (target.script === "start") score += 50;
  if (target.dir.startsWith("apps/")) score += 40;
  if (target.framework) score += 20;
  return score;
}

function pickDefaultWorkspaceTarget(targets: readonly WorkspaceTarget[]): WorkspaceTarget | undefined {
  let best: WorkspaceTarget | undefined;
  let bestScore = -1;
  for (const target of targets) {
    const score = targetPriority(target);
    if (score > bestScore) {
      best = target;
      bestScore = score;
    }
  }
  return best;
}

function workspacePatternsFrom(pkg: PackageJson | undefined, files: ProjectFiles): string[] {
  const fromPkg = parsePackageWorkspaces(pkg?.workspaces);
  const fromPnpm = parsePnpmWorkspaceYaml(files.read("pnpm-workspace.yaml"));
  if (fromPkg.length === 0) return fromPnpm;
  if (fromPnpm.length === 0) return fromPkg;
  return Array.from(new Set(fromPkg.concat(fromPnpm)));
}

function rootEntryTarget(
  pkg: PackageJson | undefined,
  entry: string,
  framework: FrameworkId | undefined,
  port: number | undefined,
): WorkspaceTarget {
  // A bare entry file is run as it is (`bun --hot` in bun-wasm refuses a file without an import
  // or export and a server with routes or WebSocket handlers); the dev-server task restarts it on edit.
  return {
    id: `entry:${entry}`,
    name: packageLabel(pkg, ""),
    dir: "",
    script: undefined,
    action: entry,
    bareEntry: true,
    framework,
    port,
    command: { command: "bun", args: [entry] },
  };
}

function rootFrameworkFallbackTarget(
  pkg: PackageJson | undefined,
  framework: FrameworkId | undefined,
  port: number | undefined,
): WorkspaceTarget | undefined {
  if (!framework || framework === "hono" || framework === "bun-serve") return undefined;
  const args = DEFAULT_DEV[framework];
  return {
    id: `framework:${framework}`,
    name: packageLabel(pkg, ""),
    dir: "",
    script: undefined,
    action: args.join(" "),
    bareEntry: false,
    framework,
    port,
    command: { command: "bunx", args },
  };
}

export function detectProjectTargets(files: ProjectFiles): ProjectTargetsDetection {
  const paths = new Set(files.paths);
  const pkgText = paths.has("package.json") ? files.read("package.json") : undefined;
  const pkg = parsePackageJson(pkgText);
  const lock = LOCKFILES.find(([name]) => paths.has(name));
  const rootTargets = packageTargets("", pkg, files);
  const primaryRootScript = rootTargets[0];
  const rootScriptText = primaryRootScript?.script ? (pkg?.scripts?.[primaryRootScript.script] ?? "") : "";
  const declared = frameworkFromDeps(pkg) ?? frameworkFromScript(rootScriptText);
  // Hono apps often `export default app`, which no pattern recognizes, so any entry file will do.
  const entry = serverEntry(paths, files, pkg) ?? (declared === "hono" ? firstEntry(paths, pkg) : undefined);
  const rootFramework = declared ?? (entry ? "bun-serve" : undefined);
  const rootPort = detectPort(rootScriptText, rootFramework, files, entry);

  const workspacePatterns = workspacePatternsFrom(pkg, files);
  const workspaceDirs = matchWorkspaceDirs(paths, workspacePatterns);
  const workspaceTargets: WorkspaceTarget[] = [];
  for (const dir of workspaceDirs) {
    const subPkg = parsePackageJson(files.read(`${dir}/package.json`));
    workspaceTargets.push(...packageTargets(dir, subPkg, files));
  }

  // Explicit root targets (scripts, or a real root server entry file) take precedence over
  // workspace apps; an inferred root framework guess (`bunx vite` from shared root
  // devDependencies) is used only when no workspace apps were discovered.
  const entryTarget =
    !primaryRootScript && entry ? rootEntryTarget(pkg, entry, rootFramework, rootPort) : undefined;
  const explicitRootTargets = entryTarget ? rootTargets.concat(entryTarget) : rootTargets;
  const defaultWorkspace = pickDefaultWorkspaceTarget(workspaceTargets);
  const inferredRoot =
    explicitRootTargets.length === 0 && !defaultWorkspace
      ? rootFrameworkFallbackTarget(pkg, rootFramework, rootPort)
      : undefined;

  const targets = inferredRoot ? [inferredRoot] : explicitRootTargets.concat(workspaceTargets);
  const chosen = explicitRootTargets[0] ?? defaultWorkspace ?? inferredRoot;
  const chosenFromWorkspace = chosen !== undefined && chosen.dir !== "";

  const detection: ProjectDetection = {
    hasPackageJson: pkgText !== undefined,
    packageManager: lock?.[1],
    lockfile: lock?.[0],
    framework: chosenFromWorkspace ? chosen.framework : (chosen?.framework ?? rootFramework),
    install: pkgText === undefined ? undefined : { command: "bun", args: ["install"] },
    devScript: chosen?.script,
    dev: chosen?.command,
    port: chosenFromWorkspace ? chosen.port : (chosen?.port ?? rootPort),
  };
  return { detection, targets, defaultTargetId: chosen?.id };
}

export function detectProject(files: ProjectFiles): ProjectDetection {
  return detectProjectTargets(files).detection;
}

/** Reads only the files detection needs from `fs`, rooted at `root`. */
export async function detectProjectTargetsInFs(
  fs: ProjectReader,
  root = "",
): Promise<ProjectTargetsDetection> {
  const top = await fs.readdir(root);
  const srcDir = top.find((entry) => entry.name === "src" && entry.kind === "directory");
  const nested = srcDir ? await fs.readdir(joinPath(root, "src")) : [];
  const paths = top.map((entry) => entry.name).concat(nested.map((entry) => `src/${entry.name}`));
  const wanted = new Set(["package.json", "pnpm-workspace.yaml"].concat(VITE_CONFIGS, SERVER_ENTRIES));
  const texts = await readTexts(
    fs,
    root,
    paths.filter((candidate) => wanted.has(candidate)),
  );
  const rootPkg = parsePackageJson(texts.get("package.json"));
  // An entry named by `module` or `main` may live anywhere in the tree.
  const declared = entryCandidates(rootPkg).filter((path) => !wanted.has(path));
  const declaredTexts = await readTexts(fs, root, declared);
  for (const [path, text] of declaredTexts) texts.set(path, text);

  const patterns = workspacePatternsFrom(rootPkg, {
    paths,
    read: (path) => texts.get(path),
  });
  const extraPaths: string[] = [];
  if (patterns.length > 0) {
    const dirs = await findWorkspaceDirsInFs(fs, root, patterns);
    const workspaceFiles = dirs.flatMap((dir) =>
      [`${dir}/package.json`].concat(VITE_CONFIGS.map((cfg) => `${dir}/${cfg}`)),
    );
    const workspaceTexts = await readTexts(fs, root, workspaceFiles);
    for (const [path, text] of workspaceTexts) {
      texts.set(path, text);
      extraPaths.push(path);
    }
  }

  return detectProjectTargets({
    paths: paths.concat(Array.from(declaredTexts.keys()), extraPaths),
    read: (path) => texts.get(path),
  });
}

export async function detectProjectInFs(fs: ProjectReader, root = ""): Promise<ProjectDetection> {
  return (await detectProjectTargetsInFs(fs, root)).detection;
}

/** The UTF-8 text of each existing file in `paths`, read in parallel. */
async function readTexts(
  fs: ProjectReader,
  root: string,
  paths: readonly string[],
): Promise<Map<string, string>> {
  const texts = await Promise.all(
    paths.map(async (path) => {
      const bytes = await fs.readFile(joinPath(root, path));
      return [path, bytes ? decodeUtf8(bytes) : undefined] as const;
    }),
  );
  return new Map(texts.filter((entry): entry is readonly [string, string] => entry[1] !== undefined));
}

function parsePackageJson(text: string | undefined): PackageJson | undefined {
  if (text === undefined) return undefined;
  try {
    // Editors on Windows sometimes save package.json with a BOM; npm and Bun accept it.
    const value: unknown = JSON.parse(text.replace(/^﻿/, ""));
    return typeof value === "object" && value !== null ? (value as PackageJson) : undefined;
  } catch {
    return undefined;
  }
}

function frameworkFromDeps(pkg: PackageJson | undefined): FrameworkId | undefined {
  if (!pkg) return undefined;
  const deps = { ...pkg.devDependencies, ...pkg.dependencies };
  return FRAMEWORK_DEPS.find(([name]) => name in deps)?.[1];
}

function frameworkFromScript(script: string): FrameworkId | undefined {
  const bin = scriptWords(script).find((word) => word in FRAMEWORK_BINS);
  return bin === undefined ? undefined : FRAMEWORK_BINS[bin];
}

/** Words of a script, skipping env assignments and runners such as `bunx` or `npx`. */
function scriptWords(script: string): string[] {
  return script
    .split(/\s+/)
    .filter(
      (word) => word !== "" && !word.includes("=") && !["bunx", "npx", "pnpx", "bun", "x"].includes(word),
    );
}

/** The first server entry file that calls `Bun.serve` or exports a fetch handler. */
function serverEntry(
  paths: ReadonlySet<string>,
  files: ProjectFiles,
  pkg: PackageJson | undefined,
): string | undefined {
  return entryCandidates(pkg).find((path) => paths.has(path) && looksLikeServer(files.read(path)));
}

function firstEntry(paths: ReadonlySet<string>, pkg: PackageJson | undefined): string | undefined {
  return entryCandidates(pkg).find((path) => paths.has(path));
}

/** `module` and `main` from `package.json`, then the usual entry file names. */
function entryCandidates(pkg: PackageJson | undefined): string[] {
  const declared = [pkg?.module, pkg?.main].filter((path): path is string => typeof path === "string");
  // normalizePath drops `./` and refuses paths that leave the project.
  const normalized = declared
    .map((path) => normalizePath(path))
    .filter((path): path is string => Boolean(path));
  return normalized.concat(SERVER_ENTRIES);
}

function looksLikeServer(text: string | undefined): boolean {
  if (text === undefined) return false;
  return /\bBun\.serve\s*\(/.test(text) || /export\s+default\s*\{[^}]*\bfetch\b/.test(text);
}

function detectPort(
  script: string,
  framework: FrameworkId | undefined,
  files: ProjectFiles,
  entry: string | undefined,
): number | undefined {
  const fromScript = /(?:--port[=\s]+|(?:^|\s)-p\s+)(\d{2,5})\b/.exec(script)?.[1];
  if (fromScript) return validPort(fromScript);
  const configured = configuredPort(framework, files, entry);
  if (configured !== undefined) return configured;
  return framework ? DEFAULT_PORTS[framework] : undefined;
}

function portSources(viteBased: boolean, entry: string | undefined): readonly string[] {
  if (viteBased) return VITE_CONFIGS;
  return entry ? [entry] : [];
}

/** A `port: N` in the Vite config (for Vite-based frameworks) or in the `Bun.serve` entry. */
function configuredPort(
  framework: FrameworkId | undefined,
  files: ProjectFiles,
  entry: string | undefined,
): number | undefined {
  const viteBased =
    framework === "vite" ||
    framework === "sveltekit" ||
    framework === "react-router" ||
    framework === "remix";
  for (const path of portSources(viteBased, entry)) {
    const text = files.read(path) ?? "";
    // In a Vite config only `server.port` counts; `preview.port` and `server.hmr.port` are other servers.
    const scope = viteBased ? topLevelOf(objectBody(text, /\bserver\s*:\s*\{/)) : text;
    const match = /\bport\s*:\s*(\d{2,5})\b/.exec(scope);
    if (match?.[1]) return validPort(match[1]);
  }
  return undefined;
}

function braceDelta(char: string | undefined): number {
  if (char === "{") return 1;
  if (char === "}") return -1;
  return 0;
}

/** The text inside the braces of the first object literal that `opener` (ending in `{`) introduces. */
function objectBody(text: string, opener: RegExp): string {
  const match = opener.exec(text);
  if (!match) return "";
  const start = match.index + match[0].length;
  let depth = 1;
  for (let index = start; index < text.length; index++) {
    depth += braceDelta(text[index]);
    if (depth === 0) return text.slice(start, index);
  }
  return text.slice(start);
}

/** Drops nested `{...}` groups, leaving only an object body's own properties. */
function topLevelOf(body: string): string {
  let previous = "";
  let current = body;
  while (current !== previous) {
    previous = current;
    current = current.replace(/\{[^{}]*\}/g, "");
  }
  return current;
}

function validPort(text: string): number | undefined {
  const port = Number(text);
  return port > 0 && port < 65536 ? port : undefined;
}
