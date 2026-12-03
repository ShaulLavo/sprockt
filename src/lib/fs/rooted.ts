// Small helpers over Waffle's `RootedFilesystem` (`@waffle-os/runtime`): errno checks, optional
// reads and stats, whole-file publication through a stage, and a recursive remove that never
// follows links. Paths are relative to the root the handle is bound to.
import type { DurableReceipt, EntryVersion, RootedFilesystem } from "@waffle-os/runtime";

/** What `RootedFilesystem.stat` returns (the root `PathStat` export is the legacy shape). */
export type RootedStat = Awaited<ReturnType<RootedFilesystem["stat"]>>;
type Durability = "visible" | "durable";

/**
 * A publication's new version, the volume mutation that made it, and its durable receipt when it
 * was asked to be durable.
 */
export interface Published {
  readonly version: EntryVersion;
  readonly mutation: bigint;
  readonly receipt?: DurableReceipt;
}

/**
 * POSIX errno values Waffle reports on `error.errno`. Waffle does not export its `Errno` table
 * from a public entry point, so the few Sprockt reacts to are named here.
 */
export const Errno = {
  ENOENT: 2,
  EACCES: 13,
  EBUSY: 16,
  EEXIST: 17,
  ENOTDIR: 20,
  EISDIR: 21,
  ERANGE: 34,
  ENOTEMPTY: 39,
  ELOOP: 40,
  ESTALE: 116,
} as const;

/** The errno a Waffle filesystem error carries, or undefined for any other error. */
function errnoOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("errno" in error)) return undefined;
  const code = (error as { readonly errno?: unknown }).errno;
  return typeof code === "number" ? code : undefined;
}

export function hasErrno(error: unknown, ...codes: readonly number[]): boolean {
  const code = errnoOf(error);
  return code !== undefined && codes.includes(code);
}

/** Nothing is at the path: it, or a directory on the way to it, does not exist. */
export function isMissing(error: unknown): boolean {
  return hasErrno(error, Errno.ENOENT, Errno.ENOTDIR);
}

/** Largest file Waffle reads in one call (its `MAX_READ_FILE_MAX_BYTES`). */
const MAX_READ_BYTES = 64 * 1024 * 1024;
/** Stage chunks stay well under one transport payload. */
const WRITE_CHUNK = 256 * 1024;

const encoder = new TextEncoder();

function toBytes(content: string | Uint8Array): Uint8Array {
  return typeof content === "string" ? encoder.encode(content) : content;
}

export async function statOrUndefined(
  root: RootedFilesystem,
  path: string,
  follow = false,
): Promise<RootedStat | undefined> {
  try {
    return await root.stat(path, { follow });
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

export interface VersionedBytes {
  readonly bytes: Uint8Array;
  readonly version: EntryVersion;
}

/** The file's bytes and version, or undefined when nothing is there or it is a directory. */
export async function readOrUndefined(
  root: RootedFilesystem,
  path: string,
): Promise<VersionedBytes | undefined> {
  try {
    return await root.readFile(path, { maxBytes: MAX_READ_BYTES });
  } catch (error) {
    if (isMissing(error) || hasErrno(error, Errno.EISDIR)) return undefined;
    throw error;
  }
}

/** How a publication may replace what is there: anything, only that version, or nothing. */
type PublishCondition =
  | { readonly ifVersion: EntryVersion; readonly exclusive?: never }
  | { readonly exclusive: true; readonly ifVersion?: never }
  | { readonly ifVersion?: never; readonly exclusive?: false };

export interface PublishRequest<D extends Durability> {
  readonly condition?: PublishCondition;
  readonly durability: D;
  /** The operation id, for `reconcile` when the outcome is unknown. A fresh one by default. */
  readonly operation?: string;
  readonly mode?: number;
}

async function staged(
  root: RootedFilesystem,
  bytes: Uint8Array,
  mode: number,
): Promise<Awaited<ReturnType<RootedFilesystem["stageFile"]>>> {
  const stage = await root.stageFile({ mode });
  try {
    for (let offset = 0; offset < bytes.byteLength; offset += WRITE_CHUNK) {
      // A stage takes its chunks in order.
      // oxlint-disable-next-line no-await-in-loop
      await stage.write(bytes.subarray(offset, offset + WRITE_CHUNK));
    }
    await stage.finish();
    return stage;
  } catch (error) {
    await stage.abort().catch(() => {});
    throw error;
  }
}

/**
 * Publishes `content` as a new file at `path` (`replaceFile`). The entry gets a new inode, so
 * this is for creating files and replacing whole files; `replaceContent` keeps an existing
 * file's identity and mode.
 */
export async function publishFile<D extends Durability>(
  root: RootedFilesystem,
  path: string,
  content: string | Uint8Array,
  request: PublishRequest<D>,
): Promise<Published> {
  const stage = await staged(root, toBytes(content), request.mode ?? 0o644);
  const options = {
    ...request.condition,
    operation: request.operation ?? crypto.randomUUID(),
    durability: request.durability,
  } as Parameters<RootedFilesystem["replaceFile"]>[2] & { durability: D };
  try {
    return await root.replaceFile(path, stage, options);
  } catch (error) {
    await stage.abort().catch(() => {});
    throw error;
  }
}

/** Replaces the content of the existing file at `path`, keeping its identity, links and mode. */
export async function publishContent<D extends Durability>(
  root: RootedFilesystem,
  path: string,
  content: string | Uint8Array,
  request: Omit<PublishRequest<D>, "condition" | "mode"> & { readonly ifVersion?: EntryVersion },
): Promise<Published> {
  const stage = await staged(root, toBytes(content), 0o644);
  const options = {
    ...(request.ifVersion ? { ifVersion: request.ifVersion } : {}),
    operation: request.operation ?? crypto.randomUUID(),
    durability: request.durability,
  };
  try {
    return await root.replaceContent(path, stage, options);
  } catch (error) {
    await stage.abort().catch(() => {});
    throw error;
  }
}

/** The watermark a sync reported: every mutation through it is durable. Undefined when volatile. */
export async function commit(root: RootedFilesystem): Promise<bigint | undefined> {
  const result = await root.sync();
  return result.kind === "durable" ? result.throughMutation : undefined;
}

export function mkdirp(root: RootedFilesystem, path: string): Promise<void> {
  return root.mkdir(path, { recursive: true });
}

/** One entry of a directory listing. */
export type RootedEntry =
  ReturnType<RootedFilesystem["readdir"]> extends AsyncIterable<readonly (infer E)[]> ? E : never;

/** Every entry of the directory at `path`, read page by page. */
export async function readEntries(
  root: RootedFilesystem,
  path: string | Uint8Array,
  pageEntries?: number,
): Promise<RootedEntry[]> {
  const entries: RootedEntry[] = [];
  for await (const page of root.readdir(path, pageEntries ? { pageEntries } : undefined)) {
    for (const entry of page) entries.push(entry);
  }
  return entries;
}

const nameDecoder = new TextDecoder("utf-8", { fatal: true });

/** A directory entry name as text, or undefined when it is not valid UTF-8. */
export function entryName(name: Uint8Array): string | undefined {
  try {
    return nameDecoder.decode(name);
  } catch {
    return undefined;
  }
}

const SLASH = 0x2f;

function childPath(directory: Uint8Array, name: Uint8Array): Uint8Array {
  if (directory.byteLength === 0) return name;
  const child = new Uint8Array(directory.byteLength + 1 + name.byteLength);
  child.set(directory);
  child[directory.byteLength] = SLASH;
  child.set(name, directory.byteLength + 1);
  return child;
}

async function ignoreMissing(operation: Promise<unknown>): Promise<void> {
  try {
    await operation;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

async function removeEntry(root: RootedFilesystem, path: Uint8Array): Promise<void> {
  let stat: RootedStat;
  try {
    stat = await root.stat(path, { follow: false });
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  if (stat.kind !== "directory") return ignoreMissing(root.unlink(path));
  const names = Array.from(await readEntries(root, path), (entry) => entry.name);
  for (const name of names) {
    // Depth first and one at a time: a directory is empty before it is removed.
    // oxlint-disable-next-line no-await-in-loop
    await removeEntry(root, childPath(path, name));
  }
  return ignoreMissing(root.rmdir(path));
}

/**
 * Removes `path` and everything under it. A symbolic link is removed itself, never followed.
 * Nothing at `path` is not an error. Waffle has no recursive remove yet (thin-Sprockt V2).
 */
export function removeTree(root: RootedFilesystem, path: string): Promise<void> {
  return removeEntry(root, encoder.encode(path));
}
