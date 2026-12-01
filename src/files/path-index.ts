// Shared pruned project path index shared by Quick Open, project search, explorer filtering,
// and ZIP export. Walks directories via `lookup()` while pruning `node_modules` and `.git` before
// descending, caches results only while a recursive filesystem watch session is actively open,
// and discards any in-flight crawl that straddles a watch drop/overflow or structural mutation.
import { createSubscribable, type Subscribable } from "@shaulavo/workbench/core";
import { PROJECT_ROOT, projectPath } from "../workspace/paths";
import { safeRelativePath } from "./paths";
import type { LookedUpEntry } from "./project-files";
import { isHeavyName, isHeavyPath, toProjectPath } from "./tree";
import type { WatchEvent } from "./watch";

const CRAWL_BATCH = 8;

export interface PathIndexFilesystem {
  lookup(path: string): Promise<LookedUpEntry | undefined>;
}

export interface ProjectPathIndex {
  /** Monotonic revision that advances only on structural/watch-open/resync changes, not content edits. */
  readonly revision: Subscribable<number>;
  /** Records watch session open (`true`) or immediate drop/close/overflow (`false`). */
  setWatchActive(watching: boolean): void;
  /** Forces a fresh crawl (e.g. on watch resync or unnamed/overflow event). */
  invalidate(): void;
  /** Records a local FileService mutation; content edits on indexed files keep the cache warm. */
  noteLocalMutation(kind: "content" | "structure", paths?: readonly string[]): void;
  /** Inspects external watch events and invalidates only on structural or unindexed non-heavy paths. */
  noteWatchEvents(events: readonly WatchEvent[]): void;
  /** Returns a fresh sorted list of non-heavy project file paths; aborts only the caller on `signal`. */
  list(options?: { readonly signal?: AbortSignal }): Promise<string[]>;
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Aborted", "AbortError");
}

function affectsIndex(paths: readonly string[]): boolean {
  return paths.some((path) => path === "" || !isHeavyPath(path));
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

function collectDirectoryChildren(
  dir: string,
  entry: LookedUpEntry | undefined,
  files: string[],
  nextDirs: string[],
): void {
  if (entry?.kind !== "dir" || !entry.children) return;
  for (const [name, child] of entry.children) {
    if (isHeavyName(name)) continue;
    const relative = dir === "" ? name : `${dir}/${name}`;
    if (!safeRelativePath(relative)) continue;
    if (child.kind === "file") files.push(relative);
    else if (child.kind === "dir") nextDirs.push(relative);
  }
}

/**
 * Breadth-first pruned listing from `PROJECT_ROOT` using `lookup()`. Never descends into
 * `node_modules` or `.git`, never follows symlinks, and skips sockets.
 */
export async function crawlPrunedProjectPaths(filesystem: PathIndexFilesystem): Promise<string[]> {
  const files: string[] = [];
  const queue: string[] = [""];
  let cursor = 0;

  while (cursor < queue.length) {
    const batch = queue.slice(cursor, cursor + CRAWL_BATCH);
    cursor += batch.length;
    // Bounded concurrency per BFS wave keeps RPC fan-out capped while overlapping lookups.
    // oxlint-disable-next-line no-await-in-loop
    const entries = await Promise.all(
      batch.map((dir) => filesystem.lookup(dir === "" ? PROJECT_ROOT : projectPath(dir))),
    );
    for (let index = 0; index < batch.length; index += 1) {
      collectDirectoryChildren(batch[index]!, entries[index], files, queue);
    }
  }

  return files.sort();
}

export function createProjectPathIndex(crawl: () => Promise<readonly string[]>): ProjectPathIndex {
  const revision = createSubscribable(0);
  let watchActive = false;
  let dirtyVersion = 0;
  let builtVersion = -1;
  let cachedPaths: readonly string[] = [];
  let cachedSet: ReadonlySet<string> = new Set();
  let inFlight: Promise<readonly string[]> | null = null;

  function markDirty(): void {
    dirtyVersion += 1;
    revision.set((value) => value + 1);
  }

  function hasCleanCache(): boolean {
    return watchActive && builtVersion === dirtyVersion;
  }

  async function runCrawlLoop(): Promise<readonly string[]> {
    while (true) {
      const target = dirtyVersion;
      const wasWatching = watchActive;
      // Retries intentionally run sequentially when dirtyVersion moves mid-crawl.
      // oxlint-disable-next-line no-await-in-loop
      const crawled = await crawl();
      if (watchActive && wasWatching && dirtyVersion === target) {
        cachedPaths = crawled;
        cachedSet = new Set(crawled);
        builtVersion = target;
        return cachedPaths;
      }
      if (!watchActive && !wasWatching && dirtyVersion === target) {
        return crawled;
      }
    }
  }

  function ensureSnapshot(): Promise<readonly string[]> {
    if (hasCleanCache()) return Promise.resolve(cachedPaths);
    if (inFlight) return inFlight;
    const promise = runCrawlLoop().finally(() => {
      if (inFlight === promise) inFlight = null;
    });
    inFlight = promise;
    return promise;
  }

  function watchEventInvalidates(event: WatchEvent): boolean {
    if (event.name === null) return true;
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
      dirtyVersion += 1;
    },
    invalidate() {
      builtVersion = -1;
      markDirty();
    },
    noteLocalMutation(kind, paths = []) {
      if (kind === "structure") {
        if (paths.length === 0 || affectsIndex(paths)) markDirty();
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
      if (hasCleanCache()) return Array.from(cachedPaths);
      const snapshot = await waitWithSignal(ensureSnapshot(), options?.signal);
      return Array.from(snapshot);
    },
  };
}
