// Shared pruned project path index shared by Quick Open, project search, explorer filtering,
// and ZIP export. Walks `/workspace` through Waffle's kernel `WalkTable` (`walkOpen` / `walkPage`)
// so directory pruning (`node_modules`, `.git`) and inode-verified confinement happen inside the
// filesystem worker with zero symlink traversal, caches results only while a recursive watch
// session is actively open, and discards any in-flight crawl that straddles watch loss or mutation.
import { createSubscribable, type Subscribable } from "@shaulavo/workbench/core";
import type { Runtime } from "@waffle-os/runtime";
import { FilesystemClient } from "@waffle-os/runtime/adapter/host";
import { PROJECT_ROOT, projectRelative } from "../workspace/paths";
import { isHeavyPath, toProjectPath } from "./tree";
import type { WatchEvent } from "./watch";

const PROJECT_DIRECTORY = PROJECT_ROOT.slice(1);
const WALK_PAGE_SIZE = 128;
const WALK_SKIP_ERRNOS = new Set([44, 54]);
const WALK_FALLBACK_ERRNOS = new Set([2, 6, 37, 58]);
const WALK_RECONNECT_ERRNOS = new Set([11]);

export interface WalkGlobPattern {
  readonly kind: "basename" | "path";
  readonly glob: string;
}

export interface WalkPlan {
  readonly include: readonly WalkGlobPattern[];
  readonly exclude: readonly WalkGlobPattern[];
  readonly excludeDirectories: readonly WalkGlobPattern[];
  readonly hidden: boolean;
  readonly maxDepth: number | null;
}

export interface WalkCursor {
  readonly id: number;
  readonly sequence: number;
}

export type WalkEntry =
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "error"; readonly path: string; readonly errno: number };

export interface WalkPage {
  readonly entries: readonly WalkEntry[];
  readonly next: WalkCursor | null;
}

export const PROJECT_WALK_PLAN: WalkPlan = {
  include: [],
  exclude: [
    { kind: "basename", glob: "node_modules" },
    { kind: "basename", glob: ".git" },
  ],
  excludeDirectories: [
    { kind: "basename", glob: "node_modules" },
    { kind: "basename", glob: ".git" },
  ],
  hidden: true,
  maxDepth: null,
};

export interface WalkClient {
  asyncCall(operation: string, args?: unknown[]): Promise<unknown>;
  dispose(): void;
}

export interface ProjectPathCrawler {
  crawl(): Promise<readonly string[]>;
  dispose(): void;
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

function affectsIndex(paths: readonly string[]): boolean {
  return paths.some((path) => path === "" || !isHeavyPath(path));
}

/**
 * Validates a project-relative path against Waffle's VFS project-path contract (`workspace/paths.ts`):
 * rejects empty paths, leading `/`, NUL bytes, and empty/`.`/`..` segments while keeping valid
 * POSIX filenames such as literal backslashes.
 */
export function isValidProjectPath(path: string): boolean {
  if (path === "" || path.startsWith("/") || path.includes("\0")) return false;
  return path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function errorCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("errno" in error)) return undefined;
  const code = (error as { readonly errno?: unknown }).errno;
  return typeof code === "number" ? code : undefined;
}

function isWalkFallbackError(error: unknown): boolean {
  const code = errorCode(error);
  return code !== undefined && WALK_FALLBACK_ERRNOS.has(code);
}

function isWalkReconnectError(error: unknown): boolean {
  const code = errorCode(error);
  return code !== undefined && WALK_RECONNECT_ERRNOS.has(code);
}

function makeWalkErrnoError(errno: number, path: string): Error & { readonly errno: number } {
  return Object.assign(new Error(`Waffle walk failed on "${path}" with errno ${errno}`), { errno });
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

function collectWalkEntries(entries: readonly WalkEntry[], files: string[]): void {
  for (const entry of entries) {
    if (entry.kind === "file") {
      if (isValidProjectPath(entry.path)) files.push(entry.path);
      continue;
    }
    if (!WALK_SKIP_ERRNOS.has(entry.errno)) throw makeWalkErrnoError(entry.errno, entry.path);
  }
}

async function resolveProjectDirectory(client: WalkClient, fsRoot: number): Promise<number | undefined> {
  const resolved = (await client.asyncCall("resolve", [fsRoot, PROJECT_DIRECTORY, false, false])) as
    | { readonly node?: number }
    | number;
  if (typeof resolved === "number" || resolved.node === undefined) return undefined;
  const stat = (await client.asyncCall("stat", [resolved.node])) as { readonly kind?: string };
  return stat.kind === "directory" ? resolved.node : undefined;
}

/**
 * Walks `/workspace` via Waffle's kernel `WalkTable` (`walkOpen` / `walkPage` / `walkClose`).
 * Prunes `node_modules` and `.git` inside the filesystem worker before descending, never follows
 * symlinks (neither final nor intermediate, via inode-pinned steps), and skips sockets.
 */
export async function walkPrunedProjectPaths(client: WalkClient, fsRoot: number): Promise<readonly string[]> {
  const projectHandle = await resolveProjectDirectory(client, fsRoot);
  if (projectHandle === undefined) return Object.freeze([]);
  const files: string[] = [];
  let cursor: WalkCursor | null = (await client.asyncCall("walkOpen", [
    projectHandle,
    PROJECT_WALK_PLAN,
  ])) as WalkCursor;
  try {
    while (cursor !== null) {
      // Pages from one walk cursor are strictly sequential.
      // oxlint-disable-next-line no-await-in-loop
      const page = (await client.asyncCall("walkPage", [
        cursor,
        { grant: false, maxEntries: WALK_PAGE_SIZE },
      ])) as WalkPage;
      cursor = page.next;
      collectWalkEntries(page.entries, files);
    }
  } finally {
    if (cursor !== null) void client.asyncCall("walkClose", [cursor]).catch(() => {});
  }
  return Object.freeze(files.sort());
}

/** Single-operation fallback using `listFiles(PROJECT_ROOT)` (direct node walk, no symlink traversal). */
export async function listProjectPaths(filesystem: {
  listFiles(path: string): Promise<string[]>;
}): Promise<readonly string[]> {
  const raw = await filesystem.listFiles(PROJECT_ROOT);
  const files: string[] = [];
  for (const absolute of raw) {
    const relative = projectRelative(absolute);
    if (relative && !isHeavyPath(relative) && isValidProjectPath(relative)) files.push(relative);
  }
  return Object.freeze(files.sort());
}

export interface WafflePathCrawlerHost {
  readonly filesystem: Pick<Runtime["filesystem"], "drain" | "fork" | "listFiles">;
}

/**
 * Kernel-confined project path crawler backed by a forked Waffle `FilesystemClient`.
 * Falls back to `listFiles` only if the backend does not support walks, hits a walk bound,
 * or encounters a permission-checked entry (e.g. a mode `0200` file) whose name `listFiles` still lists.
 */
export function createWafflePathCrawler(
  runtime: WafflePathCrawlerHost,
  openClient: (connection: ReturnType<Runtime["filesystem"]["fork"]>) => WalkClient = (connection) =>
    new FilesystemClient(connection),
): ProjectPathCrawler {
  let disposed = false;
  let client: WalkClient | undefined;
  let rootHandle: Promise<number> | undefined;

  function resetClient(target?: WalkClient): void {
    if (target && client !== target) return;
    client?.dispose();
    client = undefined;
    rootHandle = undefined;
  }

  function assertAlive(): void {
    if (disposed) throw new Error("Project path crawler has been disposed");
  }

  async function ensureRoot(): Promise<{ readonly client: WalkClient; readonly root: number }> {
    assertAlive();
    const connection = (client ??= openClient(runtime.filesystem.fork()));
    if (!rootHandle) {
      let tracked: Promise<number>;
      tracked = (connection.asyncCall("preopen", ["/"]) as Promise<number>).catch((error: unknown) => {
        if (rootHandle === tracked) rootHandle = undefined;
        resetClient(connection);
        throw error;
      });
      rootHandle = tracked;
    }
    const root = await rootHandle;
    assertAlive();
    return { client: connection, root };
  }

  return {
    async crawl() {
      assertAlive();
      await runtime.filesystem.drain();
      assertAlive();
      let activeClient: WalkClient | undefined;
      try {
        const opened = await ensureRoot();
        activeClient = opened.client;
        const paths = await walkPrunedProjectPaths(opened.client, opened.root);
        assertAlive();
        return paths;
      } catch (error) {
        if (isWalkReconnectError(error)) resetClient(activeClient);
        if (!disposed && isWalkFallbackError(error)) {
          const paths = await listProjectPaths(runtime.filesystem);
          assertAlive();
          return paths;
        }
        throw error;
      }
    },
    dispose() {
      disposed = true;
      resetClient();
    },
  };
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
