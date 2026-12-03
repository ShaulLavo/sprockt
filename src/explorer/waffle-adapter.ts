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
}

export interface WaffleAdapterOptions {
  readonly workspaceId: string;
  readonly files: FileService;
  readonly store: SprocktEditor;
  readonly onDirectoryListed?: (dirPath: string, entries: readonly DirEntry[]) => void;
  readonly onPathsMoved?: (moves: readonly { readonly from: string; readonly to: string }[]) => void;
}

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
  const { workspaceId, files, store, onDirectoryListed, onPathsMoved } = options;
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

  async function awaitSlotSettled(slot: DirSlot, initial: Promise<void>): Promise<void> {
    let current: Promise<void> | null = initial;
    while (current) {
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
      try {
        const raw = await files.readdir(dir);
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
      for (const listener of invalidationListeners) listener(resetEvent);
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

    for (const dir of directories) {
      const slot = slots.get(dir);
      if (slot) invalidateSlot(slot);
    }

    if (directories.size === 0 && change.moves.length === 0 && change.removed.length === 0) return;
    const operations: LazyInvalidationOperation[] = change.moves
      .map((m): LazyInvalidationOperation => ({ kind: "move", from: m.from, to: m.to }))
      .concat(change.removed.map((path): LazyInvalidationOperation => ({ kind: "remove", path })));
    const event: LazyInvalidationEvent = {
      reset: false,
      directories: Array.from(directories),
      operations,
    };
    for (const listener of invalidationListeners) listener(event);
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

    // Checked up front only so a batch that would collide moves nothing at all. Each move is a
    // no-replace rename (`FileService.move`), so an entry that appears in between still fails
    // that move with DestinationExistsError instead of being replaced.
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
