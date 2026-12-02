// FileService on top of Waffle's `RootedFilesystem` and watcher, enforcing project-root
// confinement, per-destination `requireDir` + `noCreateInSymlink` guards, whole-batch preflight,
// atomic CAS/exclusive/no-replace operations, and persistence tracking inside Waffle's kernel lock.
import { createSubscribable } from "@shaulavo/workbench/core";
import {
  DurableWriteError,
  RootedFilesystemError,
  type FilesystemVersion,
  type RootedFilesystem,
  type RootedMutationOptions,
  type RootedPathStat,
  type RootedRequireDir,
} from "@waffle-os/runtime";
import { createZipBlob } from "../lib/zip/zip";
import { PROJECT_ROOT, projectPath, ProjectPathError, projectRelative } from "../workspace/paths";
import { DestinationExistsError, FolderGoneError, MoveIntoItselfError } from "./errors";
import { isSameOrInside, joinPath, rebase, safeRelativePath } from "./paths";
import { createProjectPathIndex, listProjectPaths, type ProjectPathCrawler } from "./path-index";
import { createPersistence, type SaveState } from "./persistence";
import type {
  DirEntry,
  DurableWriteResult,
  FileChange,
  FileService,
  UploadItem,
  UploadResult,
  VersionedFile,
  WriteOutcome,
} from "./service";
import { isHeavyPath, sortEntries, toProjectPath } from "./tree";
import type { WatchUpdate } from "./watch";

export interface LookedUpEntry {
  readonly kind: "file" | "dir" | "socket" | "symlink";
  readonly children?: ReadonlyMap<string, { readonly kind: "file" | "dir" | "socket" | "symlink" }>;
}

/** The part of Waffle's filesystem the service needs. */
export interface ProjectFilesystem {
  bindRoot(path: string): Promise<RootedFilesystem>;
  listFiles(path: string): Promise<string[]>;
  lookup(path: string): Promise<LookedUpEntry | undefined>;
  flush(): Promise<void>;
}

export interface ProjectWatchCallbacks {
  readonly onUpdate: (update: WatchUpdate) => void;
  readonly onStateChange?: (watching: boolean) => void;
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
}

interface StatCache {
  stat(path: string, follow: boolean): Promise<RootedPathStat | undefined>;
}

interface DestinationPlan {
  readonly requireDir: RootedRequireDir | undefined;
  readonly nearestExisting: string;
}

const emptyPending = (): Pending => ({ paths: new Set(), moves: [], removed: new Set(), reset: false });

function parentOfRelative(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

function mapRootedError(error: unknown, path: string): unknown {
  if (!(error instanceof RootedFilesystemError)) return error;
  if (error.code === "outside-root") {
    return new ProjectPathError(path, "it leads outside the project");
  }
  if (error.code === "symbolic-link") {
    return new ProjectPathError(path, "it is a symbolic link, and links are not followed here");
  }
  if (error.code === "invalid-path") {
    return new ProjectPathError(path, "it is not a valid project path");
  }
  if (error.code === "stale-dir") {
    return new FolderGoneError(path);
  }
  return error;
}

function mutationOptions(requireDir: RootedRequireDir | undefined): RootedMutationOptions {
  return requireDir ? { requireDir, noCreateInSymlink: true } : { noCreateInSymlink: true };
}

function createStatCache(
  rooted: RootedFilesystem,
  run: <T>(op: () => Promise<T>, path: string) => Promise<T>,
): StatCache {
  const cache = new Map<string, Promise<RootedPathStat | undefined>>();
  return {
    stat(path, follow) {
      const key = `${follow ? "1" : "0"}:${path}`;
      const existing = cache.get(key);
      if (existing) return existing;
      const request = run(() => rooted.stat(path, { follow }), path);
      cache.set(key, request);
      return request;
    },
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
 * Walks upward from `startParent` (calling `stat(prefix, { follow: false })`) until the first
 * existing ancestor inside `/workspace` is found. Rejects immediately if that nearest existing
 * ancestor is a symlink, and captures `{ path, nodeId }` when it is a real directory.
 */
async function walkNearestAncestor(
  stats: StatCache,
  startParent: string,
  targetPath: string,
): Promise<DestinationPlan> {
  let prefix = startParent;
  while (prefix !== "") {
    // Ancestor walk checks each parent sequentially from deepest to shallowest.
    // oxlint-disable-next-line no-await-in-loop
    const ancestor = await stats.stat(prefix, false);
    if (ancestor === undefined) {
      prefix = parentOfRelative(prefix);
      continue;
    }
    if (ancestor.kind === "symlink") {
      throw new ProjectPathError(targetPath, "it is a symbolic link, and links are not followed here");
    }
    if (ancestor.kind === "dir") {
      return { requireDir: { path: prefix, nodeId: ancestor.nodeId }, nearestExisting: prefix };
    }
    return { requireDir: undefined, nearestExisting: prefix };
  }
  return { requireDir: undefined, nearestExisting: "" };
}

/**
 * Read-only preflight for a destination path:
 * - Refuses final symlinks (`follow: false`).
 * - When the destination exists (file or dir), captures `requireDir` on its parent (`follow: true`)
 *   so writing an existing file through an intra-workspace alias (`alias/main.ts`) works while
 *   retargeting or deleting that parent fails closed with `FolderGoneError`.
 * - When the destination is absent, walks upward with `follow: false` to capture the nearest
 *   existing ancestor directory (rejecting if the first existing entry is a symlink).
 */
async function preflightDestination(stats: StatCache, relativePath: string): Promise<DestinationPlan> {
  projectPath(relativePath);
  const existing = await stats.stat(relativePath, false);
  const parent = parentOfRelative(relativePath);
  if (existing !== undefined) {
    if (existing.kind === "symlink") {
      throw new ProjectPathError(relativePath, "it is a symbolic link, and links are not followed here");
    }
    if (parent === "") return { requireDir: undefined, nearestExisting: "" };
    const parentStat = await stats.stat(parent, true);
    if (parentStat?.kind === "dir") {
      return { requireDir: { path: parent, nodeId: parentStat.nodeId }, nearestExisting: parent };
    }
    return { requireDir: undefined, nearestExisting: parent };
  }
  return walkNearestAncestor(stats, parent, relativePath);
}

export function createProjectFiles(
  filesystem: ProjectFilesystem,
  watch: WatchFiles,
  crawler?: ProjectPathCrawler,
): ProjectFiles {
  const revision = createSubscribable(0);
  const saveState = createSubscribable<SaveState>("saved");
  const writable = createSubscribable(true);
  // Waffle returns a failed change to its caller and keeps the same error to throw again at the
  // next flush. An error whose operation already reported it to its own caller is not a fault of
  // the workspace, so a flush that throws exactly that error is tried again; any other error,
  // including one that cannot be matched to an operation, still fails the save state.
  const reported = new WeakSet<object>();
  const remember = (error: unknown): void => {
    if (typeof error === "object" && error !== null) reported.add(error);
  };
  const isReported = (error: unknown): boolean =>
    typeof error === "object" && error !== null && reported.has(error);

  async function flushUnlessReported(): Promise<void> {
    try {
      await filesystem.flush();
    } catch (error) {
      if (!isReported(error)) throw error;
      await filesystem.flush();
    }
  }

  const persistence = createPersistence(flushUnlessReported, (next) => saveState.set(next));

  async function pastReported<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (error) {
      if (!isReported(error)) throw error;
      return read();
    }
  }

  let rootedPromise: Promise<RootedFilesystem> | undefined;
  function getRooted(): Promise<RootedFilesystem> {
    if (!rootedPromise) {
      rootedPromise = pastReported(() => filesystem.bindRoot(PROJECT_ROOT)).catch((error: unknown) => {
        rootedPromise = undefined;
        throw error;
      });
    }
    return rootedPromise;
  }

  async function runRooted<T>(op: () => Promise<T>, path: string): Promise<T> {
    try {
      return await op();
    } catch (error) {
      remember(error);
      throw mapRootedError(error, path);
    }
  }

  async function runRootedRead<T>(op: () => Promise<T>, path: string): Promise<T> {
    try {
      return await pastReported(op);
    } catch (error) {
      throw mapRootedError(error, path);
    }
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
    touchPersistence = true,
  ): void {
    pathIndex.noteLocalMutation(kind, edited);
    if (touchPersistence) persistence.touch();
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
      return result;
    } catch (error) {
      remember(error);
      if (effects.partial.length > 0) {
        publishEffects({ paths: effects.partial }, effects.partial, "structure");
      }
      throw error;
    } finally {
      end();
    }
  }

  async function readBytesRaw(rooted: RootedFilesystem, path: string): Promise<Uint8Array | undefined> {
    projectPath(path);
    try {
      const snapshot = await pastReported(() => rooted.readFile(path, { follow: false }));
      return snapshot?.bytes;
    } catch (error) {
      if (error instanceof RootedFilesystemError && error.code === "not-file") return undefined;
      throw mapRootedError(error, path);
    }
  }

  async function readVersionedRaw(
    rooted: RootedFilesystem,
    path: string,
  ): Promise<VersionedFile | undefined> {
    projectPath(path);
    try {
      const snapshot = await pastReported(() => rooted.readFile(path, { follow: false }));
      if (!snapshot) return undefined;
      return {
        text: decoder.decode(snapshot.bytes),
        version: snapshot.version,
        byteLength: snapshot.bytes.byteLength,
      };
    } catch (error) {
      if (error instanceof RootedFilesystemError && error.code === "not-file") return undefined;
      throw mapRootedError(error, path);
    }
  }

  async function readBytes(path: string): Promise<Uint8Array | undefined> {
    projectPath(path);
    const rooted = await getRooted();
    return readBytesRaw(rooted, path);
  }

  async function readText(path: string): Promise<string | undefined> {
    const bytes = await readBytes(path);
    return bytes && decoder.decode(bytes);
  }

  async function readVersioned(path: string): Promise<VersionedFile | undefined> {
    projectPath(path);
    const rooted = await getRooted();
    return readVersionedRaw(rooted, path);
  }

  const pathIndex = createProjectPathIndex(() =>
    pastReported(() => (crawler ? crawler.crawl() : listProjectPaths(filesystem))),
  );

  function projectFiles(options?: { readonly signal?: AbortSignal }): Promise<readonly string[]> {
    return pathIndex.list(options);
  }

  async function filesInside(rooted: RootedFilesystem, path: string): Promise<string[]> {
    const stat = await runRootedRead(() => rooted.stat(path, { follow: false }), path);
    if (stat?.kind !== "dir") return [];
    const files = await pastReported(() => filesystem.listFiles(projectPath(path)));
    return files.flatMap((file) => projectRelative(file) ?? []);
  }

  async function writeSingle(path: string, content: string | Uint8Array): Promise<void> {
    projectPath(path);
    const rooted = await getRooted();
    const stats = createStatCache(rooted, runRootedRead);
    const plan = await preflightDestination(stats, path);
    await runRooted(() => rooted.writeFile(path, content, mutationOptions(plan.requireDir)), path);
  }

  async function writeIfUnchangedImpl(
    path: string,
    content: string,
    expected: string | undefined,
  ): Promise<WriteOutcome> {
    projectPath(path);
    const rooted = await getRooted();
    const stats = createStatCache(rooted, runRootedRead);
    const plan = await preflightDestination(stats, path);
    const current = await readVersionedRaw(rooted, path);
    if (current?.text !== expected) return { written: false, current: current?.text };
    const options =
      expected !== undefined && current !== undefined
        ? { ifVersion: current.version, ...mutationOptions(plan.requireDir) }
        : { exclusive: true, ...mutationOptions(plan.requireDir) };
    try {
      await rooted.writeFile(path, content, options);
      return { written: true };
    } catch (error) {
      remember(error);
      if (
        error instanceof RootedFilesystemError &&
        (error.code === "conflict" || error.code === "exists" || error.code === "stale-dir")
      ) {
        const latest = await readVersionedRaw(rooted, path).catch(() => undefined);
        return { written: false, current: latest?.text };
      }
      throw mapRootedError(error, path);
    }
  }

  async function writeDurable(
    path: string,
    content: string,
    expectedVersion: FilesystemVersion | undefined,
  ): Promise<DurableWriteResult> {
    if (revoked) throw revoked;
    projectPath(path);
    const end = persistence.begin();
    try {
      const rooted = await getRooted();
      const stats = createStatCache(rooted, runRootedRead);
      const plan = await preflightDestination(stats, path);
      const options =
        expectedVersion !== undefined
          ? { ifVersion: expectedVersion, ...mutationOptions(plan.requireDir) }
          : { exclusive: true, ...mutationOptions(plan.requireDir) };
      const receipt = await rooted.writeFileDurable(path, content, options);
      persistence.clearFailure();
      publishEffects(
        { paths: [path] },
        [path],
        expectedVersion === undefined ? "structure" : "content",
        false,
      );
      return { written: true, nextRevision: receipt.version, durable: true };
    } catch (error) {
      remember(error);
      if (error instanceof DurableWriteError && error.appliedVersion !== undefined) {
        publishEffects(
          { paths: [path] },
          [path],
          expectedVersion === undefined ? "structure" : "content",
          false,
        );
        persistence.fail(error);
        return {
          written: true,
          nextRevision: error.appliedVersion,
          durable: false,
          durabilityError: error.message,
        };
      }
      if (
        error instanceof RootedFilesystemError &&
        (error.code === "conflict" || error.code === "exists" || error.code === "stale-dir")
      ) {
        const rooted = await getRooted();
        const latest = await readVersionedRaw(rooted, path).catch(() => undefined);
        return { written: false, currentText: latest?.text, currentRevision: latest?.version };
      }
      throw mapRootedError(error, path);
    } finally {
      end();
    }
  }

  async function writeManyEntries(
    entries: readonly (readonly [string, string | Uint8Array])[],
    effects: Effects,
  ): Promise<void> {
    const rooted = await getRooted();
    const stats = createStatCache(rooted, runRootedRead);
    const planned = await mapInBatches(entries, async ([path, content]) => ({
      path,
      content,
      plan: await preflightDestination(stats, path),
    }));
    await inBatches(planned, async (item, isAborted) => {
      if (isAborted()) return;
      effects.partial.push(item.path);
      await runRooted(
        () => rooted.writeFile(item.path, item.content, mutationOptions(item.plan.requireDir)),
        item.path,
      );
    });
  }

  async function uploadEntry(
    rooted: RootedFilesystem,
    item: { readonly path: string; readonly data?: Blob; readonly plan: DestinationPlan },
    isAborted: () => boolean,
    effects: Effects,
  ): Promise<void> {
    const bytes = item.data && new Uint8Array(await item.data.arrayBuffer());
    if (isAborted()) return;
    if (bytes) {
      effects.partial.push(item.path);
      await runRooted(
        () => rooted.writeFile(item.path, bytes, mutationOptions(item.plan.requireDir)),
        item.path,
      );
      return;
    }
    effects.partial.push(item.path);
    await runRooted(() => rooted.mkdirp(item.path, mutationOptions(item.plan.requireDir)), item.path);
  }

  async function upload(items: readonly UploadItem[], directory: string): Promise<UploadResult> {
    let skipped = 0;
    const accepted = items.flatMap((item) => {
      const relative = safeRelativePath(item.path);
      const path = relative && joinPath(directory, relative);
      if (!relative || !path || isHeavyPath(relative)) {
        skipped += 1;
        return [];
      }
      return [{ path, data: item.data }];
    });
    if (directory !== "") projectPath(directory);
    if (accepted.length === 0) return { written: [], skipped };
    await mutate(
      async (effects) => {
        const rooted = await getRooted();
        const stats = createStatCache(rooted, runRootedRead);
        const planned = await mapInBatches(accepted, async (item) => ({
          ...item,
          plan: await preflightDestination(stats, item.path),
        }));
        await inBatches(planned, (item, isAborted) => uploadEntry(rooted, item, isAborted, effects));
      },
      accepted.map((item) => item.path),
    );
    return { written: accepted.map((item) => item.path), skipped };
  }

  async function moveEntry(from: string, to: string, effects: Effects): Promise<void> {
    projectPath(from);
    projectPath(to);
    if (isSameOrInside(to, from)) throw new MoveIntoItselfError(from, to);
    const rooted = await getRooted();
    const stats = createStatCache(rooted, runRootedRead);
    const sourceStat = await stats.stat(from, false);
    if (!sourceStat) throw new Error(`"${from}" does not exist`);
    const destStat = await stats.stat(to, false);
    if (destStat !== undefined) throw new DestinationExistsError(to);
    const parent = parentOfRelative(to);
    const parentPlan = await walkNearestAncestor(stats, parent, to);
    const inside = sourceStat.kind === "dir" ? await filesInside(rooted, from) : [];
    let moveRequireDir = parentPlan.requireDir;
    if (parent !== "" && parentPlan.nearestExisting !== parent) {
      await runRooted(() => rooted.mkdirp(parent, mutationOptions(parentPlan.requireDir)), to);
      const createdParent = await runRootedRead(() => rooted.stat(parent, { follow: false }), to);
      if (createdParent?.kind === "dir") {
        moveRequireDir = { path: parent, nodeId: createdParent.nodeId };
      }
    }
    try {
      await rooted.move(from, to, mutationOptions(moveRequireDir));
    } catch (error) {
      remember(error);
      if (error instanceof RootedFilesystemError && error.code === "exists") {
        throw new DestinationExistsError(to);
      }
      if (error instanceof RootedFilesystemError && error.code === "missing") {
        throw new Error(`"${from}" does not exist`, { cause: error });
      }
      throw mapRootedError(error, to);
    }
    moveOperations += 1;
    const operation = moveOperations;
    effects.moves.push(
      { from, to, operation },
      ...inside.map((file) => ({ from: file, to: rebase(file, from, to), operation })),
    );
  }

  const stopWatching = watch({
    onStateChange(watching) {
      if (revoked) return;
      pathIndex.setWatchActive(watching);
    },
    onUpdate(update) {
      if (revoked) return;
      persistence.touch();
      if (update === "resync") {
        pathIndex.invalidate();
        changedProject({}, true);
        return;
      }
      pathIndex.noteWatchEvents(update);
      const paths: string[] = [];
      let reset = false;
      for (const event of update) {
        const path = event.name === null ? undefined : toProjectPath(event.name);
        if (event.name === null) reset = true;
        else if (path !== undefined) paths.push(path);
      }
      if (reset || paths.length > 0) changedProject({ paths }, reset);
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
      const absolute = path === "" ? PROJECT_ROOT : projectPath(path);
      if (path !== "") {
        const rooted = await getRooted();
        const stat = await runRootedRead(() => rooted.stat(path, { follow: false }), path);
        if (stat?.kind === "symlink") {
          throw new ProjectPathError(path, "it is a symbolic link, and links are not followed here");
        }
        if (stat?.kind !== "dir") return undefined;
      }
      const entry = await pastReported(() => filesystem.lookup(absolute));
      if (entry?.kind !== "dir") return undefined;
      const entries: DirEntry[] = [];
      for (const [name, meta] of entry.children ?? []) {
        if (meta.kind === "dir") entries.push({ name, kind: "directory" });
        else if (meta.kind !== "socket") entries.push({ name, kind: "file" });
      }
      return sortEntries(entries);
    },
    read: readText,
    readBytes,
    readVersioned,
    async size(path) {
      projectPath(path);
      const rooted = await getRooted();
      const stat = await runRootedRead(() => rooted.stat(path, { follow: false }), path);
      if (stat?.kind === "symlink") {
        throw new ProjectPathError(path, "it is a symbolic link, and links are not followed here");
      }
      return stat?.kind === "file" ? stat.size : undefined;
    },
    async exists(path) {
      projectPath(path);
      const rooted = await getRooted();
      const stat = await runRootedRead(() => rooted.stat(path, { follow: false }), path);
      return stat !== undefined;
    },
    write: (path, content) => mutate(() => writeSingle(path, content), [path], "content"),
    writeIfUnchanged: (path, content, expected) =>
      mutate(() => writeIfUnchangedImpl(path, content, expected), [path], "content"),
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
      mutate(async () => {
        projectPath(path);
        const rooted = await getRooted();
        const stats = createStatCache(rooted, runRootedRead);
        const plan = await preflightDestination(stats, path);
        await runRooted(() => rooted.mkdirp(path, mutationOptions(plan.requireDir)), path);
      }, [path]),
    create: (path, content = "") =>
      mutate(async () => {
        projectPath(path);
        const rooted = await getRooted();
        const stats = createStatCache(rooted, runRootedRead);
        const plan = await preflightDestination(stats, path);
        try {
          await rooted.writeFile(path, content, {
            exclusive: true,
            ...mutationOptions(plan.requireDir),
          });
        } catch (error) {
          remember(error);
          if (error instanceof RootedFilesystemError && error.code === "exists") {
            throw new DestinationExistsError(path);
          }
          throw mapRootedError(error, path);
        }
      }, [path]),
    remove: (path) =>
      mutate(
        async (effects) => {
          projectPath(path);
          const rooted = await getRooted();
          const inside = await filesInside(rooted, path);
          await runRooted(() => rooted.remove(path), path);
          effects.removed.push(path, ...inside);
        },
        [path],
      ),
    move: (from, to) => mutate((effects) => moveEntry(from, to, effects), [from, to]),
    upload: (items, directory) => upload(items, directory),
    async exportZip() {
      const entries: { path: string; bytes: Uint8Array }[] = [];
      await inBatches(await projectFiles(), async (path) => {
        const bytes = await readBytes(path);
        if (bytes) entries.push({ path, bytes });
      });
      entries.sort((a, b) => (a.path < b.path ? -1 : 1));
      return createZipBlob(entries);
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
      crawler?.dispose();
    },
  };
}
