// Shared pruned project path index for Quick Open, project search, explorer filtering, and
// ZIP export. Walks the project through the `RootedFilesystem` bound at `/workspace` with paged
// `readdir`, so it never leaves the project and never follows a symbolic link. Hidden paths are
// kept; `node_modules` and `.git` are pruned before they are descended into. Results are cached
// only while a recursive watch is registered, and a crawl that straddles a watch gap or a
// mutation is thrown away (the generation check in `createProjectPathIndex`).
import { createSubscribable, type Subscribable } from "@shaulavo/workbench/core";
import type { RootedFilesystem } from "@waffle-os/runtime";
import { entryName, Errno, hasErrno, isMissing } from "../lib/fs/rooted";
import { isProjectPath } from "../workspace/paths";
import { isHeavyName, isHeavyPath, toProjectPath } from "./tree";
import type { WatchEvent } from "./watch";

/** Directory entries asked for per `readdir` page. */
const PAGE_ENTRIES = 512;
/** Directories listed at once: hides the round trip to the filesystem worker. */
const WALK_CONCURRENCY = 8;

export interface ProjectPathCrawler {
  crawl(): Promise<readonly string[]>;
  dispose(): void;
}

export interface WalkOptions {
  /** Skip `node_modules` and `.git` (and everything under them). */
  readonly prune: boolean;
}

/** The entries of one directory, or none when it went away or may not be listed. */
async function listDirectory(
  root: RootedFilesystem,
  directory: string,
): Promise<{ readonly name: string; readonly kind: string }[]> {
  const entries: { name: string; kind: string }[] = [];
  try {
    for await (const page of root.readdir(directory === "" ? "." : directory, {
      pageEntries: PAGE_ENTRIES,
    })) {
      for (const entry of page) {
        const name = entryName(entry.name);
        if (name !== undefined) entries.push({ name, kind: entry.kind });
      }
    }
  } catch (error) {
    // Removed while the walk ran, or not readable: what is in it is not listed.
    if (isMissing(error) || hasErrno(error, Errno.EACCES)) return [];
    throw error;
  }
  return entries;
}

/**
 * Every regular file below `start` ("" for the root), as paths relative to the root, sorted.
 * Symbolic links, sockets and devices are neither listed nor followed.
 */
export async function walkFiles(
  root: RootedFilesystem,
  start: string,
  options: WalkOptions,
): Promise<readonly string[]> {
  const files: string[] = [];
  const pending: string[] = [start];
  const workers = Array.from({ length: WALK_CONCURRENCY }, async () => {
    let directory = pending.pop();
    while (directory !== undefined) {
      // Each worker lists one directory at a time; the workers run side by side.
      // oxlint-disable-next-line no-await-in-loop
      const entries = await listDirectory(root, directory);
      for (const entry of entries) {
        const path = directory === "" ? entry.name : `${directory}/${entry.name}`;
        if (entry.kind === "file" && isProjectPath(path)) files.push(path);
        if (entry.kind === "directory" && !(options.prune && isHeavyName(entry.name))) pending.push(path);
      }
      directory = pending.pop();
    }
  });
  await Promise.all(workers);
  return Object.freeze(files.sort());
}

/** The pruned project listing behind `FileService.list()`, over the project's rooted filesystem. */
export function createRootedPathCrawler(acquire: () => Promise<RootedFilesystem>): ProjectPathCrawler {
  let disposed = false;
  return {
    async crawl() {
      if (disposed) throw new Error("Project path crawler has been disposed");
      return walkFiles(await acquire(), "", { prune: true });
    },
    dispose() {
      disposed = true;
    },
  };
}

export interface ProjectPathIndex {
  /** Monotonic revision that advances on structural mutations, watch open, overflow/close, and resyncs. */
  readonly revision: Subscribable<number>;
  /** Records watch session open (`true`) or immediate drop/close/overflow (`false`). */
  setWatchActive(watching: boolean): void;
  /** Forces a fresh crawl (e.g. on watch resync or unnamed/overflow event). */
  invalidate(): void;
  /** Records a local FileService mutation; content edits on indexed files keep the cache warm. */
  noteLocalMutation(kind: "content" | "structure", paths?: readonly string[]): void;
  /** Inspects external watch events and invalidates only on structural or unindexed non-heavy paths. */
  noteWatchEvents(events: readonly WatchEvent[]): void;
  /** Returns a frozen sorted list of non-heavy project file paths; aborts only the caller on `signal`. */
  list(options?: { readonly signal?: AbortSignal }): Promise<readonly string[]>;
}

interface CrawlOutcome {
  readonly version: number;
  readonly paths: readonly string[];
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Aborted", "AbortError");
}

async function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) throw abortError(signal);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function affectsIndex(paths: readonly string[]): boolean {
  return paths.some((path) => path === "" || !isHeavyPath(path));
}

export function createProjectPathIndex(crawl: () => Promise<readonly string[]>): ProjectPathIndex {
  const revision = createSubscribable(0);
  let watchActive = false;
  let dirtyVersion = 0;
  let builtVersion = -1;
  let cachedPaths: readonly string[] = Object.freeze([]);
  let cachedSet: ReadonlySet<string> = new Set();
  let inFlight: Promise<CrawlOutcome> | null = null;

  function markDirty(): void {
    dirtyVersion += 1;
    revision.set((value) => value + 1);
  }

  function hasCleanCache(): boolean {
    return watchActive && builtVersion === dirtyVersion;
  }

  async function runCrawlLoop(onDone: () => void): Promise<CrawlOutcome> {
    try {
      while (true) {
        const target = dirtyVersion;
        const wasWatching = watchActive;
        // Retries intentionally run sequentially when dirtyVersion moves mid-crawl.
        // oxlint-disable-next-line no-await-in-loop
        const crawled = Object.freeze(Array.from(await crawl()));
        if (dirtyVersion !== target) continue;
        if (watchActive && wasWatching) {
          cachedPaths = crawled;
          cachedSet = new Set(crawled);
          builtVersion = target;
          onDone();
          return { version: target, paths: cachedPaths };
        }
        if (!watchActive && !wasWatching) {
          onDone();
          return { version: target, paths: crawled };
        }
      }
    } finally {
      onDone();
    }
  }

  function ensureSnapshot(): Promise<CrawlOutcome> {
    if (inFlight) return inFlight;
    let current: Promise<CrawlOutcome> | null = null;
    const clearIfCurrent = (): void => {
      if (current !== null && inFlight === current) inFlight = null;
    };
    current = runCrawlLoop(clearIfCurrent);
    inFlight = current;
    return current;
  }

  function watchEventInvalidates(event: WatchEvent): boolean {
    const relative = toProjectPath(event.name);
    if (relative === undefined) return false;
    if (relative === "") return true;
    if (isHeavyPath(relative)) return false;
    if (event.type === "rename") return true;
    return !(hasCleanCache() && cachedSet.has(relative));
  }

  return {
    revision,
    setWatchActive(watching) {
      if (watching) {
        watchActive = true;
        markDirty();
        return;
      }
      watchActive = false;
      builtVersion = -1;
      markDirty();
    },
    invalidate() {
      builtVersion = -1;
      markDirty();
    },
    noteLocalMutation(kind, paths = []) {
      if (kind === "structure") {
        markDirty();
        return;
      }
      if (!hasCleanCache()) {
        if (paths.length === 0 || affectsIndex(paths)) markDirty();
        return;
      }
      for (const path of paths) {
        if (path !== "" && !isHeavyPath(path) && !cachedSet.has(path)) {
          markDirty();
          return;
        }
      }
    },
    noteWatchEvents(events) {
      if (events.some(watchEventInvalidates)) markDirty();
    },
    async list(options) {
      if (options?.signal?.aborted) throw abortError(options.signal);
      while (true) {
        if (hasCleanCache()) return cachedPaths;
        // Re-loops only if an invalidation landed between crawl completion and promise delivery.
        // oxlint-disable-next-line no-await-in-loop
        const outcome = await waitWithSignal(ensureSnapshot(), options?.signal);
        if (outcome.version === dirtyVersion) return outcome.paths;
      }
    },
  };
}
