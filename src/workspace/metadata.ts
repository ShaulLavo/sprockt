import type { Command, FrameworkId, PackageManager, ProjectDetection } from "../importer/detect/detect";
import type { EntryVersion, RootedFilesystem } from "@waffle-os/runtime";
import { decodeUtf8 } from "../lib/bytes";
import { Errno, hasErrno, mkdirp, publishFile, readOrUndefined } from "../lib/fs/rooted";

/**
 * Where the metadata lives: on the workspace volume's root, outside the project (`/workspace`),
 * so it never appears in the explorer, ZIP exports, share links or git, and FileService never
 * touches it. Paths are relative to a `RootedFilesystem` bound at the volume root. Guest
 * programs can write this file too, so it is parsed as untrusted input.
 */
export const WORKSPACE_META_DIR = ".sprockt";
export const WORKSPACE_META_PATH = `${WORKSPACE_META_DIR}/workspace.json`;
const PROJECT_META_DIR = ".sprockt";

/**
 * Whether a project path is a `.sprockt` folder, or something in it, or a file of that name.
 * Imported and shared files at these paths are dropped as a guard: they belong to the source.
 */
export function isMetaPath(path: string): boolean {
  return path === PROJECT_META_DIR || path.startsWith(`${PROJECT_META_DIR}/`);
}

/** The metadata file as stored, with the version a conditional write compares against. */
export interface StoredMeta {
  readonly raw: Uint8Array | undefined;
  readonly meta: WorkspaceMeta | undefined;
  /** Undefined when there is no file: a write then has to create it. */
  readonly version: EntryVersion | undefined;
}

export async function readStoredMeta(root: RootedFilesystem): Promise<StoredMeta> {
  const stored = await readOrUndefined(root, WORKSPACE_META_PATH);
  return { raw: stored?.bytes, meta: parseMeta(stored?.bytes), version: stored?.version };
}

export async function readMetaFile(root: RootedFilesystem): Promise<WorkspaceMeta | undefined> {
  return (await readStoredMeta(root)).meta;
}

/**
 * Writes the metadata durably, but only over the version that was read (`expected`), or only
 * where there is no file yet when `expected` is undefined. False when someone else changed it
 * in between: nothing was written, and the caller reads again.
 */
export async function writeMetaIf(
  root: RootedFilesystem,
  content: WorkspaceMeta | string,
  expected: EntryVersion | undefined,
): Promise<boolean> {
  const text = typeof content === "string" ? content : serializeMeta(content);
  await mkdirp(root, WORKSPACE_META_DIR);
  try {
    await publishFile(root, WORKSPACE_META_PATH, text, {
      condition: expected ? { ifVersion: expected } : { exclusive: true },
      durability: "durable",
    });
    return true;
  } catch (error) {
    if (hasErrno(error, Errno.ESTALE, Errno.EEXIST)) return false;
    throw error;
  }
}

/** Gives up on a metadata file that keeps changing under every read, rather than spinning. */
const UPDATE_ATTEMPTS = 8;

/**
 * Read-modify-write of the metadata as one step against every other writer, the shell included:
 * the write lands only over the version `change` saw, and is tried again on a fresh read
 * otherwise. `change` returns undefined to leave the file alone. Resolves with what was written.
 */
export async function updateMetaFile(
  root: RootedFilesystem,
  change: (current: WorkspaceMeta | undefined) => WorkspaceMeta | undefined,
): Promise<WorkspaceMeta | undefined> {
  for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
    // Each attempt reads what the previous one lost to.
    // oxlint-disable-next-line no-await-in-loop
    const stored = await readStoredMeta(root);
    const next = change(stored.meta);
    if (next === undefined) return undefined;
    // oxlint-disable-next-line no-await-in-loop
    if (await writeMetaIf(root, next, stored.version)) return next;
  }
  throw new Error("The workspace metadata kept changing while it was being updated");
}

export type WorkspaceSource =
  | {
      readonly kind: "github";
      readonly owner: string;
      readonly repo: string;
      readonly ref: string;
      readonly subdir: string;
      readonly commit?: string;
    }
  | { readonly kind: "share"; readonly template: string };

/**
 * Set while a workspace is still being written (an import, a share link, a template seed) and
 * cleared as the very last step. A workspace that still has it was cut off: the landing page
 * offers Retry and Delete. Sprockt never deletes such a workspace on its own.
 */
export const INCOMPLETE = "importing";

interface WorkspaceMetaFields {
  readonly name?: string;
  /** True only when Sprockt auto-assigned a generic placeholder name (e.g. blank/shared fallback). */
  readonly defaultName?: boolean;
  /** The template the workspace started from, when it did. */
  readonly template?: string;
  readonly source?: WorkspaceSource;
  readonly created?: string;
  readonly lastOpened?: string;
  readonly detected?: Partial<Pick<ProjectDetection, "framework" | "packageManager" | "devScript" | "port">>;
  /**
   * Install and dev-server commands to run on first open, once across tabs and reloads.
   */
  readonly pendingImport?: ImportPlan;
}

/** Ready workspaces omit the marker in storage. Either variant can contain recovered fields. */
export type WorkspaceMeta = WorkspaceMetaFields &
  ({ readonly state: typeof INCOMPLETE } | { readonly state?: undefined });

export interface ImportPlan {
  readonly install: Command | undefined;
  readonly dev: Command | undefined;
  readonly port: number | undefined;
}

const MAX_NAME_LENGTH = 64;
export const BLANK_DEFAULT_NAME = "workspace";

export function normalizeWorkspaceName(raw: string): string | undefined {
  const collapsed = raw.trim().replace(/\s+/g, " ");
  if (!collapsed) return undefined;
  return collapsed.slice(0, MAX_NAME_LENGTH);
}

/** Derives a clean display name for a GitHub import: subdir basename when set, otherwise repo name. */
export function deriveGitHubWorkspaceName(repo: string, subdir = ""): string {
  const segments = subdir.split("/").filter((segment) => segment !== "");
  const leaf = segments.at(-1);
  if (leaf) {
    const normalized = normalizeWorkspaceName(leaf);
    if (normalized) return normalized;
  }
  return normalizeWorkspaceName(repo) ?? BLANK_DEFAULT_NAME;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonblank(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function timestamp(value: unknown): string | undefined {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : undefined;
}

function portNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65_535
    ? value
    : undefined;
}

function readSource(value: unknown): WorkspaceSource | undefined {
  if (!isRecord(value)) return undefined;
  if (value.kind === "share") return { kind: "share", template: nonblank(value.template) ?? "blank" };
  if (value.kind !== "github") return undefined;
  const owner = nonblank(value.owner);
  const repo = nonblank(value.repo);
  if (!owner || !repo) return undefined;
  const ref = nonblank(value.ref) ?? "";
  const subdir = nonblank(value.subdir) ?? "";
  const commit = nonblank(value.commit);
  return { kind: "github", owner, repo, ref, subdir, commit };
}

const frameworks = {
  next: true,
  nuxt: true,
  astro: true,
  sveltekit: true,
  "react-router": true,
  remix: true,
  vite: true,
  hono: true,
  "bun-serve": true,
} satisfies Record<FrameworkId, true>;
const packageManagers = { bun: true, npm: true, pnpm: true, yarn: true } satisfies Record<
  PackageManager,
  true
>;

function isKnownKey<T extends object>(values: T, value: unknown): value is keyof T {
  return typeof value === "string" && Object.hasOwn(values, value);
}

function readDetection(value: unknown): WorkspaceMeta["detected"] {
  if (!isRecord(value)) return undefined;
  const { framework, packageManager } = value;
  return {
    framework: isKnownKey(frameworks, framework) ? framework : undefined,
    packageManager: isKnownKey(packageManagers, packageManager) ? packageManager : undefined,
    devScript: nonblank(value.devScript),
    port: portNumber(value.port),
  };
}

function readCommand(value: unknown): Command | undefined {
  if (!isRecord(value)) return undefined;
  const command = nonblank(value.command);
  const { args } = value;
  if (!command || !Array.isArray(args) || !args.every((arg) => typeof arg === "string")) return undefined;
  return { command, args };
}

function readPlan(value: unknown): ImportPlan | undefined {
  if (!isRecord(value)) return undefined;
  const install = readCommand(value.install);
  const dev = readCommand(value.dev);
  if (!install && !dev) return undefined;
  return { install, dev, port: portNumber(value.port) };
}

function decodeRecord(record: Record<string, unknown>): WorkspaceMeta {
  const {
    name: savedName,
    defaultName,
    template: savedTemplate,
    created: savedCreated,
    createdAt,
    lastOpened: savedLastOpened,
    source: savedSource,
    state,
    detected: savedDetection,
    pendingImport: savedPlan,
    ...extra
  } = record;
  const source = readSource(savedSource);
  const name =
    nonblank(savedName) ??
    (source?.kind === "github" ? deriveGitHubWorkspaceName(source.repo, source.subdir) : undefined);
  const template = nonblank(savedTemplate) ?? (source?.kind === "share" ? source.template : source?.kind);
  const created = timestamp(savedCreated) ?? timestamp(createdAt);
  return {
    ...extra,
    name,
    template,
    created,
    source,
    defaultName: typeof defaultName === "boolean" ? defaultName : undefined,
    lastOpened: timestamp(savedLastOpened) ?? created,
    detected: readDetection(savedDetection),
    pendingImport: readPlan(savedPlan),
    state: state === INCOMPLETE ? INCOMPLETE : undefined,
  };
}

export function serializeMeta(meta: WorkspaceMeta): string {
  return `${JSON.stringify(meta, null, 2)}\n`;
}

/** Recovers valid fields independently. A missing file or unreadable JSON has no metadata. */
export function parseMeta(raw: string | Uint8Array | undefined): WorkspaceMeta | undefined {
  const text = raw instanceof Uint8Array ? decodeUtf8(raw) : raw;
  if (!text) return undefined;
  try {
    const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
    return isRecord(value) ? decodeRecord(value) : undefined;
  } catch {
    return undefined;
  }
}
