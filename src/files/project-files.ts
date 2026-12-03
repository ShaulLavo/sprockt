// FileService on top of Waffle's `RootedFilesystem` bound at `/workspace` and its recursive
// watch. The kernel confines every operation to the project; on top of that the service
// refuses symbolic links as the entry it reads or writes and as the folder it creates in (a
// stat before each operation, kept until Waffle has a no-symlinks root option, thin-Sprockt
// V2), preflights whole batches, uses conditional and no-replace operations, and tracks what
// storage holds.
import { createSubscribable } from "@shaulavo/workbench/core";
import {
  Errno,
  type VfsPathStat,
  type DurableReceipt,
  type EntryVersion,
  type RootedFilesystem,
} from "@waffle-os/runtime";
import { isPortablePath } from "../lib/fs/path";
import {
  commit,
  hasErrno,
  isMissing,
  mkdirp,
  publishContent,
  publishFile,
  readEntries,
  readOrUndefined,
  removeTree,
  type RootedEntry,
  statOrUndefined,
} from "../lib/fs/rooted";
import { createZipBlob } from "../lib/zip/zip";
import { projectPath, ProjectPathError } from "../workspace/paths";
import { DestinationExistsError, FolderGoneError, MoveIntoItselfError } from "./errors";
import { isSameOrInside, joinPath, rebase } from "./paths";
import { createProjectPathIndex, walkFiles, type ProjectPathCrawler } from "./path-index";
import { createPersistence, type SaveState } from "./persistence";
import type {
  DirEntry,
  DurableWriteResult,
  FileChange,
  FileRevision,
  FileService,
  UploadItem,
  UploadResult,
  VersionedFile,
} from "./service";
import { isHeavyPath, sortEntries, toProjectPath } from "./tree";
import type { WatchUpdate } from "./watch";

/**
 * The project's rooted filesystem. `current` binds it on first use; `reacquire` drops the
 * binding after the watched root went away (a terminal watch gap), so the next use binds again.
 */
export interface ProjectRoot {
  current(): Promise<RootedFilesystem>;
  reacquire(): void;
}

export interface ProjectWatchCallbacks {
  readonly onUpdate: (update: WatchUpdate) => void;
  readonly onStateChange?: (watching: boolean) => void;
  /** The volume mutation a batch of watched changes made. */
  readonly onMutation?: (mutation: bigint) => void;
  /** Waffle committed every mutation through `throughMutation`. */
  readonly onDurable?: (throughMutation: bigint) => void;
  /** Binds the project root afresh: the watch calls it again after a terminal gap. */
  readonly acquire: () => Promise<RootedFilesystem>;
}

/** Subscribes to filesystem watch updates and session state transitions. Returns the stop function. */
export type WatchFiles = (callbacks: ProjectWatchCallbacks) => () => void;

/** The service plus what only the workspace session may do to it. */
export interface ProjectFiles extends FileService {
  /** Storage is gone: every later write is refused with `reason`. */
  revoke(reason: Error): void;
}

/** How long changes are gathered before the explorer is told: an install touches many files. */
const COALESCE_MS = 50;
/** Files inspected, checked, read or written at once in bulk operations, to bound memory and in-flight RPCs. */
const BATCH = 8;

interface Pending {
  paths: Set<string>;
  moves: { from: string; to: string; operation: number }[];
  removed: Set<string>;
  reset: boolean;
}

/** What one change did, beyond the paths it touched: filled in by the change itself. */
interface Effects {
  readonly paths: string[];
  readonly moves: { from: string; to: string; operation: number }[];
  readonly removed: string[];
  /** Paths written or created so far: published even if a bulk operation fails partway. */
  readonly partial: string[];
  /** The latest volume mutation a publication reported. */
  mutation?: bigint;
  /**
   * A folder was made, moved or removed. Waffle does not number those operations for the caller,
   * so the change ends with one commit, and its watermark covers them.
   */
  barrier?: boolean;
}

function noteMutation(effects: Effects, mutation: bigint): void {
  if (effects.mutation === undefined || mutation > effects.mutation) effects.mutation = mutation;
}

type StatCache = (path: string, follow: boolean) => Promise<VfsPathStat | undefined>;

interface DestinationPlan {
  /** The deepest part of the destination's folder that exists ("" for the project root). */
  readonly nearestExisting: string;
}

const LINK_REFUSAL = "it is a symbolic link, and links are not followed here";

/** An entry version as the opaque revision string editors compare (`FileRevision`). */
function encodeRevision(version: EntryVersion): FileRevision {
  return JSON.stringify([version.file, version.content, version.metadata, version.entry]);
}

/** The entry version inside a revision string, or undefined when it is not one of ours. */
function decodeRevision(revision: FileRevision): EntryVersion | undefined {
  try {
    const parts: unknown = JSON.parse(revision);
    if (!Array.isArray(parts) || parts.length !== 4 || !parts.every((part) => typeof part === "string")) {
      return undefined;
    }
    const [file, content, metadata, entry] = parts as [string, string, string, string];
    return { file, content, metadata, entry };
  } catch {
    return undefined;
  }
}

const emptyPending = (): Pending => ({ paths: new Set(), moves: [], removed: new Set(), reset: false });

function parentOfRelative(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

/** Waffle's answer for a path the project root does not allow, in the service's terms. */
function mapRootedError(error: unknown, path: string): unknown {
  // The root refuses absolute symbolic links: they name places in the guest's namespace.
  if (hasErrno(error, Errno.EACCES)) return new ProjectPathError(path, "it leads outside the project");
  if (hasErrno(error, Errno.ELOOP)) return new ProjectPathError(path, LINK_REFUSAL);
  return error;
}

function createStatCache(root: RootedFilesystem): StatCache {
  const cache = new Map<string, Promise<VfsPathStat | undefined>>();
  return (path, follow) => {
    const key = `${follow ? "1" : "0"}:${path}`;
    const existing = cache.get(key);
    if (existing) return existing;
    const request = statOrUndefined(root, path, follow).catch((error: unknown) => {
      throw mapRootedError(error, path);
    });
    cache.set(key, request);
    return request;
  };
}

function collectFulfilled<R>(outcomes: readonly PromiseSettledResult<R>[]): R[] {
  const values: R[] = [];
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") throw outcome.reason;
    values.push(outcome.value);
  }
  return values;
}

async function inBatches<T>(
  items: readonly T[],
  work: (item: T, isAborted: () => boolean) => Promise<void>,
): Promise<void> {
  let aborted = false;
  let failed = false;
  let firstError: unknown;
  const fail = (error: unknown) => {
    aborted = true;
    if (failed) return;
    failed = true;
    firstError = error;
  };
  const runOne = async (item: T) => {
    if (aborted) return;
    try {
      await work(item, () => aborted);
    } catch (error) {
      fail(error);
      throw error;
    }
  };
  for (let start = 0; start < items.length; start += BATCH) {
    if (aborted) break;
    // Each batch settles completely before the next starts or an error escapes.
    // oxlint-disable-next-line no-await-in-loop
    const outcomes = await Promise.allSettled(items.slice(start, start + BATCH).map(runOne));
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") fail(outcome.reason);
    }
  }
  if (failed) throw firstError;
}

async function mapInBatches<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += BATCH) {
    // Each batch settles completely before the next starts or an error escapes.
    // oxlint-disable-next-line no-await-in-loop
    const outcomes = await Promise.allSettled(
      items.slice(start, start + BATCH).map(async (item) => work(item)),
    );
    results.push(...collectFulfilled(outcomes));
  }
  return results;
}

/**
 * Walks upward from `startParent` (`stat` without following) to the first existing ancestor.
 * Refuses when that ancestor is a symbolic link: nothing is created inside a link.
 */
async function walkNearestAncestor(
  stat: StatCache,
  startParent: string,
  targetPath: string,
): Promise<DestinationPlan> {
  let prefix = startParent;
  while (prefix !== "") {
    // Ancestor walk checks each parent sequentially from deepest to shallowest.
    // oxlint-disable-next-line no-await-in-loop
    const ancestor = await stat(prefix, false);
    if (ancestor === undefined) {
      prefix = parentOfRelative(prefix);
      continue;
    }
    if (ancestor.kind === "symlink") throw new ProjectPathError(targetPath, LINK_REFUSAL);
    return { nearestExisting: prefix };
  }
  return { nearestExisting: "" };
}

/**
 * Read-only preflight for a destination path: refuses a final symbolic link, and when the
 * destination is absent, a symbolic link as the nearest existing folder on its way. An existing
 * file may be written through an in-project folder alias (`alias/main.ts`).
 */
async function preflightDestination(stat: StatCache, relativePath: string): Promise<DestinationPlan> {
  projectPath(relativePath);
  const existing = await stat(relativePath, false);
  const parent = parentOfRelative(relativePath);
  if (existing === undefined) return walkNearestAncestor(stat, parent, relativePath);
  if (existing.kind === "symlink") throw new ProjectPathError(relativePath, LINK_REFUSAL);
  return { nearestExisting: parent };
}

/**
 * Creates the destination's missing folders. A folder that existed at preflight is never
 * created again: if it went away meanwhile, the write fails with `FolderGoneError`.
 */
async function ensureParent(root: RootedFilesystem, path: string, plan: DestinationPlan): Promise<void> {
  const parent = parentOfRelative(path);
  if (parent === "" || plan.nearestExisting === parent) return;
  await mkdirp(root, parent);
}

/** Runs a write whose folder was planned; a folder that vanished is reported as gone. */
async function inPlannedFolder<T>(path: string, write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (isMissing(error)) throw new FolderGoneError(path);
    throw mapRootedError(error, path);
  }
}

/** Creates the file at `path`, or replaces the content of the file there (keeping its mode). */
async function writeContent(
  root: RootedFilesystem,
  path: string,
  content: string | Uint8Array,
  existing: VfsPathStat | undefined,
): Promise<bigint> {
  if (existing?.kind === "file") {
    return (await publishContent(root, path, content, { durability: "visible" })).mutation;
  }
  try {
    const created = await publishFile(root, path, content, {
      condition: { exclusive: true },
      durability: "visible",
    });
    return created.mutation;
  } catch (error) {
    // Created by someone else in between: replace its content like any other write would.
    if (!hasErrno(error, Errno.EEXIST)) throw error;
    return (await publishContent(root, path, content, { durability: "visible" })).mutation;
  }
}

/** Every file below the directory at `path`, `node_modules` and `.git` included. */
async function filesInside(root: RootedFilesystem, path: string): Promise<readonly string[]> {
  const stat = await createStatCache(root)(path, false);
  if (stat?.kind !== "directory") return [];
  return walkFiles(root, path, { prune: false });
}

/** Writes one planned entry: a file with content, or a directory without. */
async function writePlanned(
  root: RootedFilesystem,
  stat: StatCache,
  path: string,
  content: string | Uint8Array | undefined,
  effects: Effects,
): Promise<void> {
  const plan = await preflightDestination(stat, path);
  const existing = await stat(path, false);
  await inPlannedFolder(path, async () => {
    // A folder made here comes before the file's publication, whose mutation covers it.
    await ensureParent(root, path, plan);
    if (content !== undefined)
      return noteMutation(effects, await writeContent(root, path, content, existing));
    await mkdirp(root, path);
    effects.barrier = true;
  });
}

/** A listing entry as the explorer shows it: sockets are left out, everything else is a file. */
function dirEntry(name: string, kind: RootedEntry["kind"]): DirEntry[] {
  if (kind === "directory") return [{ name, kind: "directory" }];
  return kind === "socket" ? [] : [{ name, kind: "file" }];
}

/** Outcomes a failed publication reports for certain: anything else may still have committed. */
const CERTAIN_FAILURES = [
  Errno.ENOENT,
  Errno.ENOTDIR,
  Errno.EISDIR,
  Errno.EEXIST,
  Errno.ESTALE,
  Errno.EACCES,
  Errno.ELOOP,
];

export function createProjectFiles(
  project: ProjectRoot,
  watch: WatchFiles,
  crawler: ProjectPathCrawler,
): ProjectFiles {
  const revision = createSubscribable(0);
  const saveState = createSubscribable<SaveState>("saved");
  const writable = createSubscribable(true);

  // "saved" follows Waffle's numbers: mutations seen against the durable watermark. Nothing
  // here flushes on a change; Waffle commits on its own and reports it on the watch.
  const persistence = createPersistence((next) => saveState.set(next));

  /** One commit, for an action Waffle does not number or a watch gap. Its watermark is returned. */
  async function barrier(): Promise<bigint | undefined> {
    try {
      const through = await commit(await project.current());
      persistence.clearFailure();
      return through;
    } catch (error) {
      persistence.fail(error);
      return undefined;
    }
  }

  async function rootFor(path: string): Promise<RootedFilesystem> {
    projectPath(path);
    return project.current();
  }

  const decoder = new TextDecoder();
  const listeners = new Set<(change: FileChange) => void>();
  const editListeners = new Set<(paths: readonly string[]) => void>();
  let revoked: Error | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = emptyPending();
  let moveOperations = 0;

  function announce(): void {
    timer = undefined;
    const batch = pending;
    pending = emptyPending();
    revision.set((value) => value + 1);
    const change: FileChange = {
      paths: batch.reset ? [] : Array.from(batch.paths),
      reset: batch.reset,
      moves: batch.moves,
      removed: Array.from(batch.removed),
    };
    for (const listener of listeners) listener(change);
  }

  function changedProject(effects: Partial<Effects> = {}, reset = false): void {
    for (const path of effects.paths ?? []) pending.paths.add(path);
    pending.moves.push(...(effects.moves ?? []));
    for (const path of effects.removed ?? []) pending.removed.add(path);
    pending.reset ||= reset;
    timer ??= setTimeout(announce, COALESCE_MS);
  }

  function publishEffects(
    effects: Partial<Effects>,
    edited: readonly string[],
    kind: "content" | "structure" = "structure",
  ): void {
    pathIndex.noteLocalMutation(kind, edited);
    changedProject(effects);
    for (const listener of editListeners) listener(edited);
  }

  async function mutate<T>(
    change: (effects: Effects) => Promise<T>,
    paths: readonly string[],
    kind: "content" | "structure" = "structure",
  ): Promise<T> {
    if (revoked) throw revoked;
    const end = persistence.begin();
    const effects: Effects = { paths: Array.from(paths), moves: [], removed: [], partial: [] };
    try {
      const result = await change(effects);
      publishEffects(effects, effects.paths, kind);
      if (effects.barrier) {
        const through = await barrier();
        if (through !== undefined) persistence.durable(through);
      }
      return result;
    } catch (error) {
      if (effects.partial.length > 0) {
        publishEffects({ paths: effects.partial }, effects.partial, "structure");
      }
      throw error;
    } finally {
      end(effects.mutation);
    }
  }

  /** The file at `path` (never through a final symbolic link), or undefined when there is none. */
  async function readFileAt(path: string): Promise<VersionedFile | undefined> {
    const root = await rootFor(path);
    const stat = await createStatCache(root)(path, false);
    if (stat?.kind === "symlink") throw new ProjectPathError(path, LINK_REFUSAL);
    if (stat?.kind !== "file") return undefined;
    const stored = await readOrUndefined(root, path).catch((error: unknown) => {
      throw mapRootedError(error, path);
    });
    if (!stored) return undefined;
    return {
      text: decoder.decode(stored.bytes),
      version: encodeRevision(stored.version),
      byteLength: stored.bytes.byteLength,
    };
  }

  async function readBytes(path: string): Promise<Uint8Array | undefined> {
    const root = await rootFor(path);
    const stat = await createStatCache(root)(path, false);
    if (stat?.kind === "symlink") throw new ProjectPathError(path, LINK_REFUSAL);
    if (stat?.kind !== "file") return undefined;
    const stored = await readOrUndefined(root, path).catch((error: unknown) => {
      throw mapRootedError(error, path);
    });
    return stored?.bytes;
  }

  async function readText(path: string): Promise<string | undefined> {
    const bytes = await readBytes(path);
    return bytes && decoder.decode(bytes);
  }

  const pathIndex = createProjectPathIndex(() => crawler.crawl());

  function projectFiles(options?: { readonly signal?: AbortSignal }): Promise<readonly string[]> {
    return pathIndex.list(options);
  }

  async function writeSingle(path: string, content: string | Uint8Array, effects: Effects): Promise<void> {
    const root = await rootFor(path);
    await writePlanned(root, createStatCache(root), path, content, effects);
  }

  /** Whether a publication that failed with `error` committed anyway, as the volume remembers. */
  async function committedAnyway(
    root: RootedFilesystem,
    operation: string,
    error: unknown,
  ): Promise<DurableReceipt | undefined> {
    if (hasErrno(error, ...CERTAIN_FAILURES)) return undefined;
    const outcome = await root.reconcile(operation).catch(() => undefined);
    if (outcome?.status === "committed" && outcome.receipt.effect === "published") return outcome.receipt;
    // Unknown: the save state stays failed until a later commit succeeds.
    if (outcome?.status !== "not-committed") persistence.fail(error);
    return undefined;
  }

  async function writeDurable(
    path: string,
    content: string,
    expectedRevision: FileRevision | undefined,
  ): Promise<DurableWriteResult> {
    if (revoked) throw revoked;
    const expectedVersion = expectedRevision === undefined ? undefined : decodeRevision(expectedRevision);
    if (expectedRevision !== undefined && expectedVersion === undefined) {
      throw new TypeError(`Not a file revision: ${expectedRevision}`);
    }
    const root = await rootFor(path);
    const end = persistence.begin();
    const operation = crypto.randomUUID();
    const kind = expectedVersion === undefined ? "structure" : "content";
    try {
      const stat = createStatCache(root);
      const plan = await preflightDestination(stat, path);
      await inPlannedFolder(path, () => ensureParent(root, path, plan));
      const published = expectedVersion
        ? await publishContent(root, path, content, {
            ifVersion: expectedVersion,
            operation,
            durability: "durable",
          })
        : await publishFile(root, path, content, {
            condition: { exclusive: true },
            operation,
            durability: "durable",
          });
      persistence.clearFailure();
      if (published.receipt) persistence.durable(published.receipt.throughMutation);
      publishEffects({ paths: [path] }, [path], kind);
      return { written: true, nextRevision: encodeRevision(published.version) };
    } catch (error) {
      // Changed, created meanwhile, or (for a replace) deleted or moved away: a conflict.
      if (hasErrno(error, Errno.ESTALE, Errno.EEXIST) || (expectedVersion && isMissing(error))) {
        const latest = await readFileAt(path).catch(() => undefined);
        return { written: false, currentText: latest?.text, currentRevision: latest?.version };
      }
      const committed = await committedAnyway(root, operation, error);
      if (committed === undefined) throw mapRootedError(error, path);
      persistence.clearFailure();
      persistence.durable(committed.throughMutation);
      publishEffects({ paths: [path] }, [path], kind);
      return { written: true, nextRevision: encodeRevision(committed.version) };
    } finally {
      end();
    }
  }

  async function writeManyEntries(
    entries: readonly (readonly [string, string | Uint8Array])[],
    effects: Effects,
  ): Promise<void> {
    const root = await project.current();
    const stat = createStatCache(root);
    // The whole batch is checked before anything is written.
    await mapInBatches(entries, ([path]) => preflightDestination(stat, path));
    await inBatches(entries, async ([path, content], isAborted) => {
      if (isAborted()) return;
      effects.partial.push(path);
      await writePlanned(root, stat, path, content, effects);
    });
  }

  async function upload(items: readonly UploadItem[], directory: string): Promise<UploadResult> {
    let skipped = 0;
    const accepted = items.flatMap((item) => {
      if (!isPortablePath(item.path) || isHeavyPath(item.path)) {
        skipped += 1;
        return [];
      }
      return [{ path: joinPath(directory, item.path), data: item.data }];
    });
    if (directory !== "") projectPath(directory);
    if (accepted.length === 0) return { written: [], skipped };
    await mutate(
      async (effects) => {
        const root = await project.current();
        const stat = createStatCache(root);
        await mapInBatches(accepted, (item) => preflightDestination(stat, item.path));
        await inBatches(accepted, async (item, isAborted) => {
          const bytes = item.data && new Uint8Array(await item.data.arrayBuffer());
          if (isAborted()) return;
          effects.partial.push(item.path);
          await writePlanned(root, stat, item.path, bytes, effects);
        });
      },
      accepted.map((item) => item.path),
    );
    return { written: accepted.map((item) => item.path), skipped };
  }

  async function moveEntry(from: string, to: string, effects: Effects): Promise<void> {
    projectPath(from);
    projectPath(to);
    if (isSameOrInside(to, from)) throw new MoveIntoItselfError(from, to);
    const root = await project.current();
    const stat = createStatCache(root);
    const sourceStat = await stat(from, false);
    if (!sourceStat) throw new Error(`"${from}" does not exist`);
    if ((await stat(to, false)) !== undefined) throw new DestinationExistsError(to);
    const plan = await walkNearestAncestor(stat, parentOfRelative(to), to);
    const inside = sourceStat.kind === "directory" ? await filesInside(root, from) : [];
    await inPlannedFolder(to, () => ensureParent(root, to, plan));
    try {
      await root.rename(from, to, { noReplace: true });
    } catch (error) {
      if (hasErrno(error, Errno.EEXIST)) throw new DestinationExistsError(to);
      if (hasErrno(error, Errno.ENOENT)) throw new Error(`"${from}" does not exist`, { cause: error });
      throw mapRootedError(error, to);
    }
    effects.barrier = true;
    moveOperations += 1;
    const operation = moveOperations;
    effects.moves.push(
      { from, to, operation },
      ...inside.map((file) => ({ from: file, to: rebase(file, from, to), operation })),
    );
  }

  let watchedBefore = false;
  const stopWatching = watch({
    // After a terminal gap the old binding names a root that went away: bind again.
    acquire() {
      if (watchedBefore) project.reacquire();
      watchedBefore = true;
      return project.current();
    },
    onStateChange(watching) {
      if (revoked) return;
      pathIndex.setWatchActive(watching);
    },
    onMutation(mutation) {
      if (!revoked) persistence.observe(mutation);
    },
    onDurable(throughMutation) {
      if (!revoked) persistence.durable(throughMutation);
    },
    onUpdate(update) {
      if (revoked) return;
      if (update === "resync") {
        // Changes may have gone unseen: one commit made now covers them, whatever they were.
        const covered = persistence.unknown();
        void barrier().then((through) => through !== undefined && covered(through));
        pathIndex.invalidate();
        changedProject({}, true);
        return;
      }
      pathIndex.noteWatchEvents(update);
      const paths = update.flatMap((event) => toProjectPath(event.name) ?? []);
      if (paths.length > 0) changedProject({ paths });
    },
  });

  return {
    revision,
    pathRevision: pathIndex.revision,
    saveState,
    writable,
    saved: () => persistence.settled(),
    list: projectFiles,
    async readdir(path) {
      if (path !== "") projectPath(path);
      const root = await project.current();
      if (path !== "") {
        const stat = await createStatCache(root)(path, false);
        if (stat?.kind === "symlink") throw new ProjectPathError(path, LINK_REFUSAL);
        if (stat?.kind !== "directory") return undefined;
      }
      let listed: RootedEntry[];
      try {
        listed = await readEntries(root, path === "" ? "." : path);
      } catch (error) {
        if (isMissing(error)) return undefined;
        throw mapRootedError(error, path);
      }
      return sortEntries(listed.flatMap((entry) => dirEntry(decoder.decode(entry.name), entry.kind)));
    },
    read: readText,
    readBytes,
    readVersioned: readFileAt,
    async size(path) {
      const root = await rootFor(path);
      const stat = await createStatCache(root)(path, false);
      if (stat?.kind === "symlink") throw new ProjectPathError(path, LINK_REFUSAL);
      return stat?.kind === "file" ? Number(stat.size) : undefined;
    },
    async exists(path) {
      const root = await rootFor(path);
      return (await createStatCache(root)(path, false)) !== undefined;
    },
    write: (path, content) => mutate((effects) => writeSingle(path, content, effects), [path], "content"),
    writeDurable,
    async writeMany(files) {
      const entries = Object.entries(files);
      if (entries.length === 0) return;
      for (const [path] of entries) projectPath(path);
      await mutate(
        (effects) => writeManyEntries(entries, effects),
        entries.map(([path]) => path),
      );
    },
    mkdir: (path) =>
      mutate(
        async (effects) => {
          const root = await rootFor(path);
          await writePlanned(root, createStatCache(root), path, undefined, effects);
        },
        [path],
      ),
    create: (path, content = "") =>
      mutate(
        async (effects) => {
          const root = await rootFor(path);
          const plan = await preflightDestination(createStatCache(root), path);
          await inPlannedFolder(path, async () => {
            await ensureParent(root, path, plan);
            try {
              const created = await publishFile(root, path, content, {
                condition: { exclusive: true },
                durability: "visible",
              });
              noteMutation(effects, created.mutation);
            } catch (error) {
              if (hasErrno(error, Errno.EEXIST)) throw new DestinationExistsError(path);
              throw error;
            }
          });
        },
        [path],
      ),
    remove: (path) =>
      mutate(
        async (effects) => {
          const root = await rootFor(path);
          const inside = await filesInside(root, path);
          effects.barrier = true;
          await removeTree(root, path).catch((error: unknown) => {
            throw mapRootedError(error, path);
          });
          effects.removed.push(path, ...inside);
        },
        [path],
      ),
    move: (from, to) => mutate((effects) => moveEntry(from, to, effects), [from, to]),
    upload: (items, directory) => upload(items, directory),
    async exportZip() {
      const portable: string[] = [];
      const skipped: string[] = [];
      for (const path of await projectFiles()) (isPortablePath(path) ? portable : skipped).push(path);
      const entries: { path: string; bytes: Uint8Array }[] = [];
      await inBatches(portable, async (path) => {
        const bytes = await readBytes(path);
        if (bytes) entries.push({ path, bytes });
      });
      entries.sort((a, b) => (a.path < b.path ? -1 : 1));
      return { blob: await createZipBlob(entries), skipped };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeEdits(listener) {
      editListeners.add(listener);
      return () => editListeners.delete(listener);
    },
    revoke(reason) {
      revoked = reason;
      writable.set(false);
      persistence.stop(reason);
    },
    dispose() {
      clearTimeout(timer);
      listeners.clear();
      editListeners.clear();
      stopWatching();
      crawler.dispose();
    },
  };
}
