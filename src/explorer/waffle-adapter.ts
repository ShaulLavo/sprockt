// Adapts Sprockt's Waffle FileService + EditorStore to @shaulavo/workbench/core's lazy FileSystemAdapter.
import type {
  DirectoryLoadState,
  FileSystemAdapter,
  LazyInvalidationEvent,
  LazyInvalidationOperation,
  Subscribable,
  TreeEditOptions,
  TreeEditResult,
  TreeMoveTarget,
} from "@shaulavo/workbench/core";
import {
  ancestorsOf,
  isSameOrInside,
  normalizeTreePath,
  parentOf,
  topLevelPaths,
} from "@shaulavo/workbench/tree/model";
import type { SprocktEditor } from "../editor/adapter";
import { DestinationExistsError } from "../files/errors";
import { rebase } from "../files/paths";
import type { DirEntry, FileService } from "../files/service";

interface DirSlot {
  state: DirectoryLoadState;
  readonly listeners: Set<() => void>;
  readonly subscribable: Subscribable<DirectoryLoadState>;
  inFlight: Promise<void> | null;
  generation: number;
  stale: boolean;
  /** When the next listing may start: the last one's end plus its duration times `LISTING_PACE`. */
  nextListingAt: number;
  /** The directory changed while a listing was pending: invalidate it once that listing lands. */
  changedWhileListing: boolean;
}

/**
 * A directory changing without pause (a bulk write, an unpacking archive) is listed again after
 * every change batch. Each listing copies the whole directory out of the filesystem worker that is
 * also doing the writes, so listing back to back costs time proportional to the directory's size
 * on every batch: quadratic in the number of files written. Waiting this many times the last
 * listing's duration before the next one keeps listings to a quarter of the time. A small
 * directory lists in a millisecond or two, so its wait is too short to see.
 *
 * A change to a directory whose listing is pending does not cancel that listing: the listing
 * lands, then the directory is invalidated once more. Cancelling it would starve the directory
 * whenever changes come faster than it lists, and it would never show at all.
 */
const LISTING_PACE = 3;
/** A shorter wait is not worth a timer: the directory lists at once. */
const MIN_LISTING_WAIT_MS = 1;
/** One stalled listing (a throttled tab, a sleeping machine) holds the next one back no longer. */
const MAX_LISTING_WAIT_MS = 2_000;

export interface WaffleAdapterOptions {
  readonly workspaceId: string;
  readonly files: FileService;
  readonly store: SprocktEditor;
  readonly onDirectoryListed?: (dirPath: string, entries: readonly DirEntry[]) => void;
  readonly onPathsMoved?: (moves: readonly { readonly from: string; readonly to: string }[]) => void;
  /** Waits `ms` before a paced listing. Tests replace it to see the waits. */
  readonly sleep?: (ms: number) => Promise<void>;
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface WaffleFileSystemHandle {
  readonly adapter: FileSystemAdapter;
  /** Seeds a directory listing fetched outside the adapter (e.g., auto-opener). */
  seedDirectory(dirPath: string, entries: readonly DirEntry[]): void;
  /** Re-reads a directory from Waffle immediately. */
  refreshDirectory(dirPath: string): Promise<void>;
  /** Preflights collisions across the batch, then moves each path under editor locks. */
  movePaths(moves: readonly { readonly from: string; readonly to: string }[]): Promise<void>;
  /** Removes one or more paths cleanly, preserving unsaved tabs as missing. */
  removePaths(paths: readonly string[]): Promise<void>;
  /** Cleans up reactive subscriptions. */
  dispose(): void;
}

export function createWaffleFileSystemAdapter(options: WaffleAdapterOptions): WaffleFileSystemHandle {
  const { workspaceId, files, store, onDirectoryListed, onPathsMoved, sleep = pause } = options;
  const slots = new Map<string, DirSlot>();
  const invalidationListeners = new Set<(event: LazyInvalidationEvent) => void>();
  let disposed = false;

  function ensureSlot(rawDir: string): DirSlot {
    const dir = normalizeTreePath(rawDir);
    const existing = slots.get(dir);
    if (existing) return existing;
    const listeners = new Set<() => void>();
    const slot: DirSlot = {
      state: { status: "idle" },
      listeners,
      inFlight: null,
      generation: 0,
      stale: false,
      nextListingAt: 0,
      changedWhileListing: false,
      subscribable: {
        getSnapshot: () => slot.state,
        subscribe(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      },
    };
    slots.set(dir, slot);
    return slot;
  }

  function setSlotState(slot: DirSlot, next: DirectoryLoadState): void {
    slot.state = next;
    for (const listener of slot.listeners) listener();
  }

  function invalidateSlot(slot: DirSlot): void {
    slot.generation += 1;
    slot.inFlight = null;
    slot.stale = true;
    if (slot.state.status === "loading") setSlotState(slot, { status: "idle" });
  }

  function seedDirectory(rawDir: string, entries: readonly DirEntry[]): void {
    const dir = normalizeTreePath(rawDir);
    const slot = ensureSlot(dir);
    invalidateSlot(slot);
    slot.stale = false;
    setSlotState(slot, { status: "loaded", entries });
  }

  function emitInvalidation(event: LazyInvalidationEvent): void {
    for (const listener of invalidationListeners) listener(event);
  }

  /**
   * Invalidates a directory whose change was held while it listed. On the next task, so the
   * caller that asked for the listing takes it in before it hears the directory changed again.
   */
  function invalidateHeldChange(dir: string, slot: DirSlot): void {
    if (!slot.changedWhileListing) return;
    slot.changedWhileListing = false;
    setTimeout(() => {
      if (disposed || slots.get(dir) !== slot) return;
      if (slot.inFlight) {
        slot.changedWhileListing = true;
        return;
      }
      invalidateSlot(slot);
      emitInvalidation({ reset: false, directories: [dir], operations: [] });
    }, 0);
  }

  async function awaitSlotSettled(slot: DirSlot, initial: Promise<void>): Promise<void> {
    let current: Promise<void> | null = initial;
    while (current !== null) {
      // oxlint-disable-next-line no-await-in-loop
      await current;
      if (disposed || !slot.inFlight || slot.inFlight === current) break;
      current = slot.inFlight;
    }
  }

  async function loadDirectory(rawDir: string, loadOptions?: { readonly force?: boolean }): Promise<void> {
    if (disposed) return;
    const dir = normalizeTreePath(rawDir);
    const slot = ensureSlot(dir);
    if (slot.inFlight && !loadOptions?.force) return awaitSlotSettled(slot, slot.inFlight);
    if (!loadOptions?.force && !slot.stale && slot.state.status === "loaded") return;

    if (slot.state.status === "idle" || slot.state.status === "error") {
      setSlotState(slot, { status: "loading" });
    }

    const gen = ++slot.generation;
    const request = (async () => {
      const wait = Math.min(slot.nextListingAt - performance.now(), MAX_LISTING_WAIT_MS);
      if (wait >= MIN_LISTING_WAIT_MS) {
        await sleep(wait);
        // A newer request, a seed or a reset took over while this one waited.
        if (disposed || slot.generation !== gen) return;
      }
      // A change held while this request waited is in the listing it is about to take.
      slot.changedWhileListing = false;
      const started = performance.now();
      try {
        const raw = await files.readdir(dir);
        const ended = performance.now();
        slot.nextListingAt = ended + (ended - started) * LISTING_PACE;
        if (disposed || slot.generation !== gen) return;
        const list = raw ?? [];
        slot.stale = false;
        setSlotState(slot, { status: "loaded", entries: list });
        onDirectoryListed?.(dir, list);
      } catch (error) {
        if (disposed || slot.generation !== gen) return;
        setSlotState(slot, {
          status: "error",
          message: error instanceof Error ? error.message : String(error),
          retryable: true,
        });
      }
    })();

    slot.inFlight = request;
    try {
      await request;
    } finally {
      if (slot.inFlight === request) slot.inFlight = null;
      if (slot.inFlight === null) invalidateHeldChange(dir, slot);
    }
    // Wait for any superseding reload to publish before resolving so callers
    // (such as workbench's stale-directory reload check) never observe the pre-reload snapshot.
    if (!disposed && slot.inFlight && slot.inFlight !== request) {
      await awaitSlotSettled(slot, slot.inFlight);
    }
  }

  const unsubFiles = files.subscribe((change) => {
    if (disposed) return;
    if (change.reset) {
      for (const slot of slots.values()) invalidateSlot(slot);
      const resetEvent: LazyInvalidationEvent = {
        reset: true,
        directories: [],
        operations: [],
      };
      emitInvalidation(resetEvent);
      return;
    }

    const directories = new Set<string>();
    const markPathAndAncestors = (rawPath: string) => {
      const normalized = normalizeTreePath(rawPath);
      if (!normalized) {
        directories.add("");
        return;
      }
      const parent = parentOf(normalized);
      directories.add(parent);
      if (slots.has(normalized)) directories.add(normalized);
      if (!slots.has(parent)) directories.add("");
      for (const ancestor of ancestorsOf(normalized)) {
        if (slots.has(ancestor)) directories.add(ancestor);
        const ancParent = parentOf(ancestor);
        if (slots.has(ancParent)) directories.add(ancParent);
      }
    };

    for (const p of change.paths) markPathAndAncestors(p);
    for (const p of change.removed) markPathAndAncestors(p);
    for (const m of change.moves) {
      markPathAndAncestors(m.from);
      markPathAndAncestors(m.to);
    }

    const operations: LazyInvalidationOperation[] = change.moves
      .map((m): LazyInvalidationOperation => ({ kind: "move", from: m.from, to: m.to }))
      .concat(change.removed.map((path): LazyInvalidationOperation => ({ kind: "remove", path })));
    // Moves and removals change what the tree already shows, so they invalidate at once.
    const holdable = operations.length === 0;
    const invalidated: string[] = [];
    for (const dir of directories) {
      const slot = slots.get(dir);
      if (holdable && slot?.inFlight) {
        slot.changedWhileListing = true;
        continue;
      }
      if (slot) invalidateSlot(slot);
      invalidated.push(dir);
    }

    if (invalidated.length === 0 && holdable) return;
    emitInvalidation({ reset: false, directories: invalidated, operations });
  });

  async function moveOne(rawFrom: string, rawTo: string): Promise<void> {
    const from = normalizeTreePath(rawFrom);
    const to = normalizeTreePath(rawTo);
    await store.moveWithLock(from, to, () => files.move(from, to));
    onPathsMoved?.([{ from, to }]);
  }

  async function runMoveBatch(
    moves: readonly TreeMoveTarget[],
    moveOptions?: TreeEditOptions,
  ): Promise<TreeEditResult> {
    const normalized = moves
      .map((move) => ({ from: normalizeTreePath(move.from), to: normalizeTreePath(move.to) }))
      .filter((move) => move.from.length > 0 && move.to.length > 0);
    if (normalized.length === 0) return { status: "completed" };

    const seenDestinations = new Set<string>();
    for (const move of normalized) {
      if (seenDestinations.has(move.to)) {
        return { status: "failed", count: 0, error: new DestinationExistsError(move.to) };
      }
      seenDestinations.add(move.to);
    }

    const sourceSet = new Set(normalized.map((move) => move.from));
    const toCheck = normalized.filter((move) => !sourceSet.has(move.to));
    const occupied = await Promise.all(toCheck.map((move) => files.exists(move.to)));
    const collisionIndex = occupied.findIndex(Boolean);
    if (collisionIndex >= 0) {
      return { status: "failed", count: 0, error: new DestinationExistsError(toCheck[collisionIndex]!.to) };
    }

    let count = 0;
    for (const move of normalized) {
      if (moveOptions?.signal?.aborted) return { status: "stopped", count };
      try {
        // oxlint-disable-next-line no-await-in-loop
        await moveOne(move.from, move.to);
        count += 1;
      } catch (error) {
        return { status: "failed", count, error };
      }
    }
    return { status: "completed" };
  }

  async function movePaths(moves: readonly { readonly from: string; readonly to: string }[]): Promise<void> {
    const result = await runMoveBatch(moves);
    if (result.status === "failed") throw result.error;
  }

  async function removePaths(rawPaths: readonly string[]): Promise<void> {
    const roots = topLevelPaths(rawPaths.map(normalizeTreePath).filter(Boolean));
    for (const target of roots) {
      // oxlint-disable-next-line no-await-in-loop
      await files.remove(target);
      for (const tab of store.tabs.getSnapshot()) {
        if (!isSameOrInside(tab.path, target)) continue;
        if (!store.hasUnsaved(tab.path)) store.close(tab.path);
      }
    }
  }

  const adapter: FileSystemAdapter = {
    workspaceId,
    writable: files.writable,
    listFiles: () => files.list(),
    readText: (path) => files.read(path),
    size: (path) => files.size(path),
    async createFile(rawPath, content) {
      const target = normalizeTreePath(rawPath);
      try {
        await files.create(target, content);
        store.open(target, { focus: true });
      } finally {
        await loadDirectory(parentOf(target), { force: true });
      }
    },
    async createDirectory(rawPath) {
      const target = normalizeTreePath(rawPath);
      try {
        await files.mkdir(target);
      } finally {
        await loadDirectory(parentOf(target), { force: true });
      }
    },
    move: runMoveBatch,
    remove: (path) => removePaths([path]),
    upload: (dirPath, items) => files.upload(items, normalizeTreePath(dirPath)),
    lazy: {
      getDirectoryState: (dirPath) => ensureSlot(dirPath).subscribable,
      loadDirectory,
      subscribeInvalidation(listener) {
        invalidationListeners.add(listener);
        return () => {
          invalidationListeners.delete(listener);
        };
      },
    },
  };

  return {
    adapter,
    seedDirectory,
    refreshDirectory: (dirPath) => loadDirectory(dirPath, { force: true }),
    movePaths,
    removePaths,
    dispose() {
      disposed = true;
      unsubFiles();
      invalidationListeners.clear();
    },
  };
}

/** Rebases a set of expanded directory paths after one or more moves/renames. */
export function rebaseExpandedPaths(
  paths: readonly string[],
  moves: readonly { readonly from: string; readonly to: string }[],
): string[] {
  return paths.map((entry) => {
    let next = entry;
    for (const m of moves) {
      next = rebase(next, m.from, m.to);
    }
    return next;
  });
}
