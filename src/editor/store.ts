// The editor's state for one workspace: open tabs, the active tab, file buffers, where to reveal,
// and whether quick open or project search is showing. Other panes (the explorer, the title bar)
// drive the editor only through this store.
import { createSubscribable, type Subscribable } from "@shaulavo/workbench/core";
import type { FileChange, FileService } from "../files/service";
import { createAutosave, loadAutosaveSetting, storeAutosaveSetting } from "./autosave";
import { createBufferSet, freeName, isDetached, originalPath, type Buffer, type BufferSet } from "./buffers";
import { EDITOR_COPY } from "./copy";
import { loadTabs, saveTabs } from "./persist";
import { createDraftKeeper } from "./recovery";
import { closeTab, moveTab, openTab, pinTab, renamedPath, renameTabs, type EditorTab } from "./tabs";

export type { EditorTab } from "./tabs";

export interface OpenOptions {
  /** Open as a preview tab, replaced by the next preview until it is edited or pinned. */
  readonly preview?: boolean;
  /** 1-based line to reveal and put the caret on. */
  readonly line?: number;
  /** 1-based column on that line. */
  readonly column?: number;
  /** Move keyboard focus into the editor once the file shows (implied by `line`). */
  readonly focus?: boolean;
}

/** A request to focus or reveal a line in the editor; `seq` makes a repeat a new request. */
export interface RevealRequest {
  readonly path: string;
  readonly line?: number;
  readonly column?: number;
  readonly focus?: boolean;
  readonly seq: number;
}

/** The file on screen changed on disk under unsaved edits, or a save found it changed. */
export interface Conflict {
  readonly path: string;
  /** What the file holds now; undefined when it was deleted. */
  readonly diskText: string | undefined;
}

/** Confirmation dialog state for a staged batch of tabs awaiting close. */
export interface PendingClose {
  readonly paths: readonly string[];
  readonly saving: boolean;
  readonly error: string | undefined;
}

export interface MoveLock {
  /** `moved`: the move happened, so saves wait for its change event as well. */
  release(moved: boolean): void;
}

export interface EditorStore {
  readonly tabs: Subscribable<readonly EditorTab[]>;
  /** The selected tab. */
  readonly active: Subscribable<string | undefined>;
  /** The file on screen. It trails `active` while the selected file is being read. */
  readonly displayed: Subscribable<string | undefined>;
  /** Whether the file on screen has unsaved edits. */
  readonly dirty: Subscribable<boolean>;
  /** Set while the file on screen has a conflict; cleared when the person chose a version. */
  readonly conflict: Subscribable<Conflict | undefined>;
  /** Whether `path` has unsaved edits, on screen or in a background tab. */
  hasUnsaved(path: string): boolean;
  readonly buffers: BufferSet;
  readonly reveal: Subscribable<RevealRequest | undefined>;
  open(path: string, options?: OpenOptions): void;
  /** Closes a tab without asking; callers confirm unsaved changes first. */
  close(path: string): void;
  move(from: number, to: number): void;
  pin(path: string): void;
  /**
   * Locks paths for a move (the explorer's rename or drag): waits for saves writing there, and
   * holds new saves until `release`. Released after a successful move, saves wait further until
   * the change event reporting the move was applied, so they write to the new path.
   */
  lockPaths(roots: readonly string[]): Promise<MoveLock>;
  /** Saves the file on screen, or `path` when given. Never the file merely selected. */
  save(path?: string): Promise<void>;
  /** Saves every file with unsaved edits. A conflict stays a conflict. */
  saveAll(): Promise<void>;
  /** Whether autosave is on (the person's setting, kept in this browser). */
  readonly autosave: Subscribable<boolean>;
  setAutosave(enabled: boolean): void;
  /** Autosaves now rather than after the idle wait: the page was hidden or the editor lost focus. */
  flushAutosave(): Promise<void>;
  /**
   * The page was hidden or is going away: every unsaved text is left for recovery first (so the
   * save below is never its only copy), then autosaved. The copy goes once the text is durable.
   */
  pageHidden(): Promise<void>;
  /** Keeps the edits of the file on screen over the disk version, and saves them. */
  keepMine(): Promise<void>;
  /** Replaces the edits of the file on screen with what the file holds now. */
  takeTheirs(): Promise<void>;
  /** Lets go of buffers whose tab is gone; the editor view calls it after a late load. */
  releaseClosed(): void;
  /** Set by the editor view when it shows a file; nothing else calls it. */
  setDisplayed(path: string | undefined): void;
  readonly quickOpen: Subscribable<boolean>;
  readonly quickOpenSeed: Subscribable<string>;
  setQuickOpen(open: boolean, seed?: string): void;
  readonly searchOpen: Subscribable<boolean>;
  setSearchOpen(open: boolean): void;
  /** Bumped to ask the search panel to focus its query field. */
  readonly searchFocus: Subscribable<number>;
  /** Tabs awaiting save/discard confirmation before closing. */
  readonly pendingClose: Subscribable<PendingClose | undefined>;
  requestClose(paths: readonly string[]): void;
  resolvePendingClose(action: "save" | "discard" | "cancel"): Promise<void>;
  dispose(): void;
}

export interface EditorWorkspace {
  readonly id: string;
  readonly files: Pick<
    FileService,
    "read" | "writeIfUnchanged" | "saved" | "revision" | "writable" | "subscribe"
  >;
}

function sameConflict(a: Conflict | undefined, b: Conflict | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.path === b.path && a.diskText === b.diskText;
}

function samePendingClose(a: PendingClose | undefined, b: PendingClose | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.saving !== b.saving || a.error !== b.error || a.paths.length !== b.paths.length) return false;
  return a.paths.every((path, index) => path === b.paths[index]);
}

/** Creates an editor store for one workspace. Call `dispose()` when its view unmounts. */
export function createEditorStore(workspace: EditorWorkspace): EditorStore {
  const saved = loadTabs(workspace.id);
  const tabs = createSubscribable<readonly EditorTab[]>(saved.tabs);
  const active = createSubscribable<string | undefined>(saved.active);
  const displayed = createSubscribable<string | undefined>(undefined);
  const dirty = createSubscribable(false);
  const conflict = createSubscribable<Conflict | undefined>(undefined, sameConflict);
  const reveal = createSubscribable<RevealRequest | undefined>(undefined);
  const quickOpen = createSubscribable(false);
  const quickOpenSeed = createSubscribable("");
  const searchOpen = createSubscribable(false);
  const searchFocus = createSubscribable(0);
  interface CloseTarget {
    readonly tabToken: number;
    readonly buffer: Buffer | undefined;
    readonly dirty: boolean;
  }
  interface StagedClose {
    readonly targets: readonly CloseTarget[];
    readonly saving: boolean;
    readonly error: string | undefined;
  }
  let stagedClose: StagedClose | undefined;
  const pendingClose = createSubscribable<PendingClose | undefined>(undefined, samePendingClose);
  let tabTokenSeq = 0;
  const nextTabToken = () => (tabTokenSeq += 1);
  const tabTokens = new Map<string, number>();
  for (const tab of saved.tabs) tabTokens.set(tab.path, nextTabToken());
  let revealSeq = 0;

  function syncTabTokens(nextTabs: readonly EditorTab[]): void {
    const keep = new Set(nextTabs.map((tab) => tab.path));
    for (const path of tabTokens.keys()) {
      if (!keep.has(path)) tabTokens.delete(path);
    }
    for (const tab of nextTabs) {
      if (!tabTokens.has(tab.path)) tabTokens.set(tab.path, nextTabToken());
    }
  }

  function renameTabTokens(previous: readonly EditorTab[], from: string, to: string): void {
    const incoming = new Map<string, number>();
    for (const tab of previous) {
      const moved = renamedPath(tab.path, from, to);
      if (moved === tab.path) continue;
      incoming.set(moved, tabTokens.get(tab.path) ?? nextTabToken());
    }
    const next = new Map<string, number>();
    for (const tab of previous) {
      const moved = renamedPath(tab.path, from, to);
      if (next.has(moved)) continue;
      const replaced = moved === tab.path && (moved === to || moved.startsWith(`${to}/`));
      const token = replaced
        ? (incoming.get(moved) ?? nextTabToken())
        : (tabTokens.get(tab.path) ?? nextTabToken());
      next.set(moved, token);
    }
    tabTokens.clear();
    for (const [path, token] of next) tabTokens.set(path, token);
  }

  function setQuickOpen(open: boolean, seed = ""): void {
    quickOpenSeed.set(open ? seed : "");
    quickOpen.set(open);
  }

  function commit(nextTabs: readonly EditorTab[], nextActive: string | undefined): void {
    syncTabTokens(nextTabs);
    tabs.set(nextTabs);
    active.set(nextActive);
    saveTabs(workspace.id, { tabs: nextTabs, active: nextActive });
    publishPendingClose();
  }

  /**
   * Lets go of buffers whose tab is gone (a replaced preview, a load that finished too late). The
   * buffer on screen is kept until the editor shows another one: it can still be typed in.
   */
  function releaseClosed(): void {
    const keep = new Set(tabs.getSnapshot().map((tab) => tab.path));
    const shown = displayed.getSnapshot();
    if (shown !== undefined) keep.add(shown);
    for (const path of buffers.paths()) if (!keep.has(path)) buffers.release(path);
  }

  const pin = (path: string) => commit(pinTab(tabs.getSnapshot(), path), active.getSnapshot());

  /** An edit pins a preview; an edit to a file whose preview was just replaced brings its tab back. */
  function edited(path: string): void {
    const list = tabs.getSnapshot();
    if (list.some((tab) => tab.path === path)) return pin(path);
    commit(list.concat([{ path, preview: false }]), active.getSnapshot());
  }

  const autosaveOn = createSubscribable(loadAutosaveSetting(localStorage));
  const autosave = createAutosave({
    buffers: {
      paths: () => buffers.paths(),
      get: (path) => buffers.get(path),
      save: (path, options) => buffers.save(path, options),
    },
    enabled: () => autosaveOn.getSnapshot(),
    writable: () => workspace.files.writable.getSnapshot(),
    isDetached,
    onError: (error) => console.error("Saving failed", error),
  });

  const drafts = createDraftKeeper({
    storage: localStorage,
    workspace: workspace.id,
    tab: crypto.randomUUID(),
    locks: typeof navigator === "undefined" ? undefined : navigator.locks,
    renamedPath,
  });

  const buffers = createBufferSet(workspace.files, {
    onEdit: edited,
    onChange: () => autosave.edited(),
    // A copy a gone tab left stays until a flush covering that version is durable.
    recover: (path, version) => drafts.recover(path, version),
    onDurable: (path, version) => drafts.settled(path, version),
  });

  function leaveUnsaved(): void {
    const snapshot = buffers.unsavedSnapshot();
    drafts.leave(snapshot.drafts, snapshot.versions);
  }

  const shownBuffer = () => {
    const path = displayed.getSnapshot();
    return path === undefined ? undefined : buffers.get(path);
  };

  function publishDisplayedState(): void {
    const buffer = shownBuffer();
    dirty.set(buffer?.dirty.getSnapshot() ?? false);
    const currentConflict = buffer?.conflict.getSnapshot();
    conflict.set(
      buffer && currentConflict ? { path: buffer.path, diskText: currentConflict.diskText } : undefined,
    );
  }

  function computePendingClose(): PendingClose | undefined {
    const staged = stagedClose;
    if (!staged) return undefined;
    const dirtyPaths = staged.targets.flatMap((target) => {
      if (!target.dirty || !target.buffer) return [];
      return buffers.get(target.buffer.path) === target.buffer ? [target.buffer.path] : [];
    });
    const fallbackPaths = staged.targets.flatMap((target) => {
      const path = target.buffer?.path ?? pathForToken(target.tabToken);
      return path === undefined ? [] : [path];
    });
    const paths = dirtyPaths.length > 0 ? dirtyPaths : fallbackPaths;
    return { paths, saving: staged.saving, error: staged.error };
  }

  function publishPendingClose(): void {
    pendingClose.set(computePendingClose());
  }

  function setStagedClose(next: StagedClose | undefined): void {
    stagedClose = next;
    publishPendingClose();
  }

  const save = async (path = displayed.getSnapshot()) => {
    if (path === undefined) return;
    // Exclusive creation still turns a name taken in the meantime into a conflict.
    await buffers.save(isDetached(path) ? await attach(path) : path);
  };

  /** Moves a single tab, the file on screen and the selection from one exact path to another. */
  function retarget(from: string, to: string, current: string | undefined): string | undefined {
    const list = tabs.getSnapshot();
    const token = tabTokens.get(from);
    if (token !== undefined) {
      tabTokens.delete(from);
      tabTokens.set(to, token);
    }
    const nextTabs = list.some((tab) => tab.path === from)
      ? list.map((tab) => (tab.path === from ? { path: to, preview: false } : tab))
      : list.concat([{ path: to, preview: false }]);
    commit(nextTabs, current === from ? to : current);
    if (displayed.getSnapshot() === from) {
      displayed.set(to);
      publishDisplayedState();
    }
    return current === from ? to : current;
  }

  /**
   * Tabs, the file on screen and buffers (with unsaved text and undo) follow a move. A draft or
   * pending undurable write at a destination is not dropped: it moves aside to a free name first.
   */
  function applyRename(from: string, to: string): void {
    const follows = (path: string) => renamedPath(path, from, to) !== path;
    const shown = displayed.getSnapshot();
    const displaced = buffers.rename(from, to);
    const affected =
      displaced.length > 0 ||
      tabs.getSnapshot().some((tab) => follows(tab.path)) ||
      (shown !== undefined && follows(shown));
    if (!affected) {
      drafts.renamed(from, to);
      return;
    }
    let current = active.getSnapshot();
    for (const aside of displaced) {
      // Drafts recovered from other tabs go with the oldest text set aside that covers them
      // (displacements come oldest first), so that text's durable save clears them.
      drafts.handedOver(aside.from, aside.to, aside.version);
      if (aside.buffer) current = retarget(aside.from, aside.to, current);
      else commit(tabs.getSnapshot().concat([{ path: aside.to, preview: false }]), current);
    }
    drafts.renamed(from, to);
    const moved = displayed.getSnapshot();
    const previousTabs = tabs.getSnapshot();
    renameTabTokens(previousTabs, from, to);
    commit(
      renameTabs(previousTabs, from, to),
      current === undefined ? undefined : renamedPath(current, from, to),
    );
    if (moved !== undefined) {
      displayed.set(renamedPath(moved, from, to));
      publishDisplayedState();
    }
    // One path can split into two detached drafts (a pending write and newer edits), and this
    // tab's single recovery copy at that path belongs to only one of them. A fresh snapshot gives
    // each its own copy, with its own version, before anything can settle the wrong one.
    if (displaced.length > 0) leaveUnsaved();
  }

  /** The last move operation applied; FileService numbers them in the order they happened. */
  let lastOperation = 0;
  /** Locks waiting for the change event that reports their move before they let saves through. */
  let afterNextChange: (() => void)[] = [];

  /**
   * Moves come from FileService change events only, applied once each and in order: the first
   * entry of an operation is the file or folder that moved, the entries after it with the same
   * operation list the files inside it and are covered by applying the first. Applying a move only
   * changes which path a buffer points at; nothing is written. The revision sync that follows
   * compares each moved buffer with its new file, so different disk text under unsaved edits
   * shows as a conflict.
   */
  function applyChange(change: FileChange): void {
    for (const move of change.moves) {
      if (move.operation <= lastOperation) continue;
      lastOperation = move.operation;
      applyRename(move.from, move.to);
    }
    if (change.removed.length > 0) buffers.markRemoved(change.removed);
    if (change.moves.length > 0) void buffers.sync();
    const waiting = afterNextChange;
    afterNextChange = [];
    for (const release of waiting) release();
  }

  // Resolves once this tab loses the workspace: a move waiting for saves then gives up.
  const revoked = Promise.withResolvers<void>();
  const handleWritableChange = () => {
    if (workspace.files.writable.getSnapshot()) return;
    revoked.resolve();
    // Once another tab owns the workspace this tab cannot save. Its unsaved text is left where
    // that tab finds it when it opens the file, and this tab no longer holds it.
    leaveUnsaved();
    drafts.release();
  };
  handleWritableChange();

  async function lockPaths(roots: readonly string[]): Promise<MoveLock> {
    const lock = await Promise.race([
      buffers.lock(roots),
      revoked.promise.then((): never => {
        throw new Error("This workspace is open in another tab, so this tab can no longer change files.");
      }),
    ]);
    return {
      release(moved) {
        // Saves wait until the editor has followed the move, so they write to the new path.
        if (moved) afterNextChange.push(() => lock.release());
        else lock.release();
      },
    };
  }

  /** A detached draft is saved under a free name next to where it was, picked now. */
  async function attach(key: string): Promise<string> {
    const original = originalPath(key);
    const known = new Set(
      tabs
        .getSnapshot()
        .map((tab) => tab.path)
        .concat(buffers.paths()),
    );
    for (;;) {
      const candidate = freeName(original, (path) => known.has(path));
      // oxlint-disable-next-line no-await-in-loop -- names are tried one after another
      if ((await workspace.files.read(candidate)) === undefined) {
        applyRename(key, candidate);
        return candidate;
      }
      known.add(candidate);
    }
  }

  const unsubBuffers = buffers.generation.subscribe(() => {
    publishDisplayedState();
    publishPendingClose();
  });
  const unsubRevision = workspace.files.revision.subscribe(() => void buffers.sync());
  // Moves and deletes made through FileService (the explorer, another pane) say exactly what
  // happened, in order: a folder lists every file inside it. Changes by the shell or another tab
  // only arrive as changed paths, and the revision sync marks a vanished file deleted.
  const unsubFiles = workspace.files.subscribe(applyChange);
  const unsubWritable = workspace.files.writable.subscribe(handleWritableChange);
  // Showing another file autosaves the one that was on screen (and any other pending edit).
  const unsubDisplayed = displayed.subscribe(() => {
    publishDisplayedState();
    void autosave.flush();
  });
  // Detached drafts have no path in the file tree: if another attached tab last wrote the saved
  // tab list, surface any recoverable detached drafts from gone tabs as open tabs here.
  let disposed = false;
  async function discoverDetached(): Promise<void> {
    const detached = await drafts.recoverablePaths(isDetached);
    if (disposed || detached.length === 0) return;
    const openPaths = new Set(tabs.getSnapshot().map((tab) => tab.path));
    const missing = detached.filter((path) => !openPaths.has(path));
    if (missing.length > 0) {
      commit(
        tabs.getSnapshot().concat(missing.map((path) => ({ path, preview: false }))),
        active.getSnapshot() ?? missing[0],
      );
    }
    const loaded = await Promise.all(
      detached.map(async (path) => ({ path, buffer: await buffers.load(path) })),
    );
    if (disposed) return;
    for (const item of loaded) {
      if (item.buffer) continue;
      const next = closeTab(tabs.getSnapshot(), item.path, active.getSnapshot());
      commit(next.tabs, next.active);
    }
  }
  void discoverDetached();

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    unsubBuffers();
    unsubRevision();
    unsubFiles();
    unsubWritable();
    unsubDisplayed();
    autosave.dispose();
    buffers.dispose();
    drafts.release();
  }

  async function saveAll(): Promise<void> {
    const saves = buffers.dirtyPaths.getSnapshot().map((path) => save(path));
    const outcomes = await Promise.allSettled(saves);
    const failed = outcomes.find(
      (outcome): outcome is PromiseRejectedResult => outcome.status === "rejected",
    );
    if (failed) throw failed.reason;
  }

  function closeOne(path: string): void {
    const wasDirty = buffers.get(path)?.dirty.getSnapshot() ?? false;
    const next = closeTab(tabs.getSnapshot(), path, active.getSnapshot());
    commit(next.tabs, next.active);
    buffers.release(path);
    // Closing a dirty tab confirmed dropping its unsaved edits. Closing a clean tab whose
    // save has not flushed yet keeps any recovery copy until that flush finishes.
    if (wasDirty || !buffers.unsaved().has(path)) drafts.settled(path);
  }

  function pathForToken(token: number): string | undefined {
    for (const [path, candidate] of tabTokens) {
      if (candidate === token) return path;
    }
    return undefined;
  }

  function currentPathOf(target: CloseTarget): string | undefined {
    const buffer = target.buffer;
    if (buffer) return buffers.get(buffer.path) === buffer ? buffer.path : undefined;
    const path = pathForToken(target.tabToken);
    if (path === undefined) return undefined;
    return buffers.get(path)?.dirty.getSnapshot() ? undefined : path;
  }

  function requestClose(paths: readonly string[]): void {
    if (paths.length === 0 || stagedClose !== undefined) return;
    const openSet = new Set(tabs.getSnapshot().map((tab) => tab.path));
    const targets: CloseTarget[] = [];
    for (const path of new Set(paths)) {
      if (!openSet.has(path)) continue;
      const tabToken = tabTokens.get(path) ?? nextTabToken();
      tabTokens.set(path, tabToken);
      const buffer = buffers.get(path);
      targets.push({ tabToken, buffer, dirty: buffer?.dirty.getSnapshot() ?? false });
    }
    if (targets.length === 0) return;
    if (!targets.some((target) => target.dirty)) {
      for (const target of targets) {
        const path = pathForToken(target.tabToken);
        if (path !== undefined) closeOne(path);
      }
      return;
    }
    // Stage the full batch (clean + dirty) so Cancel leaves the entire tab set untouched.
    setStagedClose({ targets, saving: false, error: undefined });
  }

  async function saveAndCloseTarget(target: CloseTarget): Promise<string | undefined> {
    const buffer = target.buffer;
    if (!buffer) {
      const path = currentPathOf(target);
      if (path !== undefined) closeOne(path);
      return undefined;
    }
    if (buffers.get(buffer.path) !== buffer) return undefined;
    if (buffer.dirty.getSnapshot()) {
      try {
        await save(buffer.path);
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }
    // Re-check buffer identity after async save (saving a detached draft renames buffer.path in place).
    if (buffers.get(buffer.path) !== buffer) return undefined;
    if (buffer.dirty.getSnapshot()) return EDITOR_COPY.externalChangeConflict;
    closeOne(buffer.path);
    return undefined;
  }

  async function resolvePendingClose(action: "save" | "discard" | "cancel"): Promise<void> {
    const staged = stagedClose;
    if (!staged || staged.saving) return;
    if (action === "cancel") {
      setStagedClose(undefined);
      return;
    }
    if (action === "discard") {
      setStagedClose(undefined);
      for (const target of staged.targets) {
        const path = currentPathOf(target);
        if (path !== undefined) closeOne(path);
      }
      return;
    }
    setStagedClose({ ...staged, saving: true, error: undefined });
    const remaining: CloseTarget[] = [];
    let firstError: string | undefined;
    for (const target of staged.targets) {
      // oxlint-disable-next-line no-await-in-loop -- save and close each confirmed target in order
      const error = await saveAndCloseTarget(target);
      if (error === undefined) continue;
      remaining.push(target);
      firstError ??= error;
    }
    setStagedClose(
      remaining.length > 0 ? { targets: remaining, saving: false, error: firstError } : undefined,
    );
  }

  return {
    tabs,
    active,
    displayed,
    setDisplayed(path) {
      displayed.set(path);
      publishDisplayedState();
      releaseClosed();
    },
    buffers,
    reveal,
    quickOpen,
    quickOpenSeed,
    setQuickOpen,
    searchOpen,
    searchFocus,
    pendingClose,
    requestClose,
    resolvePendingClose,
    save,
    saveAll,
    autosave: autosaveOn,
    setAutosave(enabled) {
      autosaveOn.set(enabled);
      storeAutosaveSetting(localStorage, enabled);
      if (enabled) void autosave.flush();
    },
    flushAutosave: () => autosave.flush(),
    pageHidden() {
      // The page may never run again: the text goes to storage first, then the save is tried.
      leaveUnsaved();
      return autosave.flush();
    },
    setSearchOpen(open) {
      searchOpen.set(open);
      if (open) searchFocus.set((value) => value + 1);
    },
    dirty,
    conflict,
    hasUnsaved: (path) => buffers.dirtyPaths.getSnapshot().includes(path),
    open(path, options = {}) {
      const preview = options.preview ?? false;
      // A preview with unsaved edits is never replaced: it becomes an ordinary tab first.
      const list = tabs.getSnapshot();
      const previous = list.find((tab) => tab.preview && tab.path !== path);
      if (preview && previous && buffers.dirtyPaths.getSnapshot().includes(previous.path)) {
        pin(previous.path);
      }
      commit(openTab(tabs.getSnapshot(), path, { preview, after: active.getSnapshot() }), path);
      releaseClosed();
      if (options.line === undefined && !options.focus) return;
      revealSeq += 1;
      reveal.set({ path, line: options.line, column: options.column, focus: options.focus, seq: revealSeq });
    },
    close: closeOne,
    move: (from, to) => commit(moveTab(tabs.getSnapshot(), from, to), active.getSnapshot()),
    pin,
    lockPaths,
    async keepMine() {
      const path = displayed.getSnapshot();
      if (path === undefined) return;
      await buffers.keepMine(path);
      await save(path);
    },
    async takeTheirs() {
      const path = displayed.getSnapshot();
      if (path === undefined) return;
      await buffers.takeTheirs(path);
      drafts.settled(path);
    },
    releaseClosed,
    dispose,
  };
}
