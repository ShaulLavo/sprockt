// Adapts Sprockt's Waffle FileService, recovery drafts, and autosave onto `@shaulavo/workbench`'s
// `EditorDocumentAdapter` and `EditorGroupAdapter` (backed by workbench's shared `draft-store`).
import {
  createSubscribable,
  type DocumentConflict,
  type DocumentId,
  type EditorDocumentAdapter,
  type EditorGroupAdapter,
  type EditorGroupsSnapshot,
  type EditorTabDescriptor,
  type GroupId,
  type LoadedDocument,
  type Subscribable,
  type WriteOutcome,
} from "@shaulavo/workbench/core";
import {
  discardDocumentDraft,
  getDirtyDocumentSnapshots,
  getDocumentDraft,
  getOpenDocumentDraftIds,
  isDraftEntryDirty,
  languageIdForPath,
  loadDocumentDraft,
  lockDocumentPaths,
  persistDocumentDraft,
  subscribeDraftStore,
  syncDocumentDraftFromDisk,
  type DocumentDraftEntry,
  type ReconciledMoveState,
} from "@shaulavo/workbench/editor";
import type { FilesystemVersion } from "@waffle-os/runtime";
import type { FileChange, FileService } from "../files/service";
import { fileTabTone } from "../ui/tab-colors";
import { createAutosave, loadAutosaveSetting, storeAutosaveSetting, type AutosaveTimers } from "./autosave";
import { EDITOR_COPY, fill } from "./copy";
import { loadTabs, saveTabs } from "./persist";
import { createDraftKeeper, type Draft } from "./recovery";

export const SPROCKT_EDITOR_GROUP_ID: GroupId = "main";

const EMPTY_CONFLICT: Subscribable<DocumentConflict | undefined> = createSubscribable(undefined);

export interface EditorTab {
  /** Project-relative path, or a NUL-prefixed detached draft key. */
  readonly path: string;
  /** A preview tab is replaced by the next preview until edited or pinned. */
  readonly preview: boolean;
}

export type TabCloseScope = "self" | "others" | "right" | "saved" | "all";

export interface OpenOptions {
  readonly preview?: boolean;
  readonly line?: number;
  readonly column?: number;
  readonly focus?: boolean;
}

export interface RevealRequest {
  readonly path: string;
  readonly line?: number;
  readonly column?: number;
  readonly focus?: boolean;
  readonly seq: number;
}

export interface PendingClose {
  readonly paths: readonly string[];
  readonly saving: boolean;
  readonly error: string | undefined;
}

export interface EditorWorkspace {
  readonly id: string;
  readonly files: Pick<
    FileService,
    "readVersioned" | "size" | "writeDurable" | "revision" | "writable" | "subscribe"
  >;
}

export interface CreateSprocktEditorOptions {
  readonly storage?: Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;
  readonly locks?: LockManager | undefined;
  readonly autosaveTimers?: AutosaveTimers;
  readonly autosaveDelay?: number;
  readonly now?: () => number;
}

export interface SprocktEditor {
  readonly documents: EditorDocumentAdapter;
  readonly groups: EditorGroupAdapter;
  readonly tabs: Subscribable<readonly EditorTab[]>;
  readonly active: Subscribable<string | undefined>;
  readonly displayed: Subscribable<string | undefined>;
  readonly dirty: Subscribable<boolean>;
  readonly dirtyPaths: Subscribable<readonly string[]>;
  readonly reveal: Subscribable<RevealRequest | undefined>;
  readonly autosave: Subscribable<boolean>;
  readonly quickOpen: Subscribable<boolean>;
  readonly quickOpenSeed: Subscribable<string>;
  readonly searchOpen: Subscribable<boolean>;
  readonly searchFocus: Subscribable<number>;
  readonly pendingClose: Subscribable<PendingClose | undefined>;
  hasUnsaved(path: string): boolean;
  open(path: string, options?: OpenOptions): void;
  close(path: string): void;
  move(from: number, to: number): void;
  pin(path: string): void;
  setDisplayed(path: string | undefined): void;
  setAutosave(enabled: boolean): void;
  setQuickOpen(open: boolean, seed?: string): void;
  setSearchOpen(open: boolean): void;
  requestClose(paths: readonly string[]): void;
  resolvePendingClose(action: "save" | "discard" | "cancel"): Promise<void>;
  save(path?: string): Promise<void>;
  saveAll(): Promise<void>;
  flushAutosave(): Promise<void>;
  pageHidden(): Promise<void>;
  /** Serializes a filesystem move against in-flight saves/loads and reconciles Waffle revisions. */
  moveWithLock(from: string, to: string, executeMove: () => Promise<void>): Promise<void>;
  /** Synchronizes open drafts against the current disk state. */
  syncFromDisk(): Promise<void>;
  dispose(): void;
}

/** True for displaced drafts whose key starts with NUL (`\0displaced:...` or legacy `\0unsaved:...`). */
export const isDetached = (key: string): boolean => key.startsWith("\0");

/** The project path a detached draft came from, or the key itself for an ordinary path. */
export function originalPath(key: string): string {
  if (!isDetached(key)) return key;
  const slash = key.indexOf("/");
  return slash >= 0 ? key.slice(slash + 1) : key;
}

/** `dir/a.txt` becomes `dir/a (draft).txt`, then `dir/a (draft 2).txt`, until one is free. */
export function freeName(path: string, taken: (path: string) => boolean): string {
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  const split = dot > slash + 1 ? dot : path.length;
  const stem = path.slice(0, split);
  const extension = path.slice(split);
  for (let count = 1; ; count += 1) {
    const candidate =
      count === 1
        ? fill(EDITOR_COPY.savedDraftName, { stem, extension })
        : fill(EDITOR_COPY.savedDraftNameNumbered, { stem, count, extension });
    if (!taken(candidate)) return candidate;
  }
}

/** The path after a file or one of its parent directories moved, or the same path. */
export function renamedPath(path: string, from: string, to: string): string {
  if (path === from) return to;
  return path.startsWith(`${from}/`) ? to + path.slice(from.length) : path;
}

export function openTab(
  tabs: readonly EditorTab[],
  path: string,
  options: { readonly preview: boolean; readonly after?: string },
): EditorTab[] {
  const existing = tabs.findIndex((tab) => tab.path === path);
  if (existing >= 0) return options.preview ? tabs.slice() : pinTab(tabs, path);
  const tab: EditorTab = { path, preview: options.preview };
  const previewIndex = options.preview ? tabs.findIndex((candidate) => candidate.preview) : -1;
  if (previewIndex >= 0) return tabs.slice(0, previewIndex).concat([tab], tabs.slice(previewIndex + 1));
  const anchor =
    options.after === undefined ? -1 : tabs.findIndex((candidate) => candidate.path === options.after);
  const at = anchor >= 0 ? anchor + 1 : tabs.length;
  return tabs.slice(0, at).concat([tab], tabs.slice(at));
}

export function pinTab(tabs: readonly EditorTab[], path: string): EditorTab[] {
  return tabs.map((tab) => (tab.path === path && tab.preview ? { path, preview: false } : tab));
}

export function closeTab(
  tabs: readonly EditorTab[],
  path: string,
  active: string | undefined,
): { tabs: EditorTab[]; active: string | undefined } {
  const index = tabs.findIndex((tab) => tab.path === path);
  if (index < 0) return { tabs: tabs.slice(), active };
  const remaining = tabs.slice(0, index).concat(tabs.slice(index + 1));
  if (active !== path) return { tabs: remaining, active };
  const next = remaining[Math.min(index, remaining.length - 1)];
  return { tabs: remaining, active: next?.path };
}

export function moveTab(tabs: readonly EditorTab[], from: number, to: number): EditorTab[] {
  const moved = tabs[from];
  if (!moved) return tabs.slice();
  const rest = tabs.slice(0, from).concat(tabs.slice(from + 1));
  const at = Math.max(0, Math.min(to, rest.length));
  return rest.slice(0, at).concat([moved], rest.slice(at));
}

export function renameTabs(tabs: readonly EditorTab[], from: string, to: string): EditorTab[] {
  const seen = new Set<string>();
  return tabs.flatMap((tab) => {
    const path = renamedPath(tab.path, from, to);
    if (seen.has(path)) return [];
    seen.add(path);
    return [path === tab.path ? tab : { path, preview: tab.preview }];
  });
}

export function tabsToClose(
  tabs: readonly EditorTab[],
  scope: TabCloseScope,
  anchorPath: string,
  isDirty: (path: string) => boolean,
): string[] {
  if (scope === "self") return tabs.some((tab) => tab.path === anchorPath) ? [anchorPath] : [];
  if (scope === "all") return tabs.map((tab) => tab.path);
  if (scope === "saved") return tabs.filter((tab) => !isDirty(tab.path)).map((tab) => tab.path);
  if (scope === "others") return tabs.filter((tab) => tab.path !== anchorPath).map((tab) => tab.path);
  const index = tabs.findIndex((tab) => tab.path === anchorPath);
  if (index < 0) return [];
  return tabs.slice(index + 1).map((tab) => tab.path);
}

export function adjacentTab(
  tabs: readonly EditorTab[],
  active: string | undefined,
  delta: 1 | -1,
): EditorTab | undefined {
  if (tabs.length <= 1) return undefined;
  const index = active === undefined ? -1 : tabs.findIndex((tab) => tab.path === active);
  const start = index < 0 ? 0 : index;
  return tabs[(start + delta + tabs.length) % tabs.length];
}

const basenameOf = (path: string): string => {
  const real = originalPath(path);
  return real.slice(real.lastIndexOf("/") + 1);
};

const dirnameOf = (path: string): string => {
  const real = originalPath(path);
  return real.slice(0, Math.max(real.lastIndexOf("/"), 0));
};

function isSameOrInside(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function samePendingClose(a: PendingClose | undefined, b: PendingClose | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.saving === b.saving && a.error === b.error && sameStringList(a.paths, b.paths);
}

function buildGroupSnapshot(
  tabs: readonly EditorTab[],
  active: string | undefined,
  documents: EditorDocumentAdapter,
): EditorGroupsSnapshot {
  const shared = new Map<string, number>();
  for (const tab of tabs) {
    const label = basenameOf(tab.path);
    shared.set(label, (shared.get(label) ?? 0) + 1);
  }
  const descriptors = tabs.map((tab): EditorTabDescriptor => {
    const label = basenameOf(tab.path);
    const entry = getDocumentDraft(documents, tab.path);
    const missing = entry?.missing ?? isDetached(tab.path);
    const dirty = entry !== undefined && isDraftEntryDirty(entry);
    const real = originalPath(tab.path);
    const hint = (shared.get(label) ?? 0) > 1 ? dirnameOf(tab.path) || "/" : undefined;
    const title = missing ? `${real} · ${EDITOR_COPY.deletedFile}` : real;
    return {
      id: tab.path,
      documentId: tab.path,
      kind: "file",
      path: tab.path,
      label,
      hint,
      title,
      tone: fileTabTone(real),
      preview: tab.preview,
      dirty,
      missing,
    };
  });
  return {
    activeGroupId: SPROCKT_EDITOR_GROUP_ID,
    root: {
      kind: "group",
      id: SPROCKT_EDITOR_GROUP_ID,
      selectedTabId: active ?? null,
      tabs: descriptors,
    },
  };
}

async function reconcileMovedDrafts(
  documents: EditorDocumentAdapter,
  files: EditorWorkspace["files"],
  from: string,
  to: string,
): Promise<Map<DocumentId, ReconciledMoveState>> {
  const reconciled = new Map<DocumentId, ReconciledMoveState>();
  const affected = getOpenDocumentDraftIds(documents).filter((id) => renamedPath(id, from, to) !== id);
  await Promise.all(
    affected.map(async (oldId) => {
      const entry = getDocumentDraft(documents, oldId);
      const newId = renamedPath(oldId, from, to);
      if (!entry) return;
      try {
        const snapshot = await files.readVersioned(newId);
        if (!snapshot) {
          reconciled.set(newId, { kind: "missing" });
          return;
        }
        const baselineMatches =
          entry.diskBaselineText === snapshot.text ||
          (entry.diskBaselineText === undefined && !isDraftEntryDirty(entry));
        if (baselineMatches) {
          reconciled.set(newId, { kind: "unchanged", revision: snapshot.version });
          return;
        }
        reconciled.set(newId, {
          kind: "conflict",
          diskText: snapshot.text,
          diskRevision: snapshot.version,
        });
      } catch (error) {
        reconciled.set(newId, {
          kind: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }),
  );
  return reconciled;
}

function buildLoadedDocument(
  id: DocumentId,
  disk: Awaited<ReturnType<EditorWorkspace["files"]["readVersioned"]>>,
  recovered: Draft | undefined,
  onAlreadyMatchesDisk: () => void,
): LoadedDocument | undefined {
  const languageId = languageIdForPath(originalPath(id)) ?? undefined;
  if (!disk && !recovered) return undefined;
  if (!disk && recovered) {
    return {
      text: "",
      revision: undefined,
      byteLength: 0,
      missing: true,
      languageId,
      recoveredDraft: { text: recovered.text, baseRevision: undefined, baseText: undefined },
    };
  }
  if (!disk) return undefined;
  if (!recovered) {
    return { text: disk.text, revision: disk.version, byteLength: disk.byteLength, languageId };
  }
  if (recovered.text === disk.text && recovered.baseText === disk.text) {
    onAlreadyMatchesDisk();
    return { text: disk.text, revision: disk.version, byteLength: disk.byteLength, languageId };
  }
  const conflictWithDisk = recovered.baseText !== disk.text;
  return {
    text: disk.text,
    revision: disk.version,
    byteLength: disk.byteLength,
    languageId,
    recoveredDraft: {
      text: recovered.text,
      baseRevision: conflictWithDisk ? undefined : disk.version,
      baseText: recovered.baseText,
      conflictWithDisk,
    },
  };
}

interface CloseTarget {
  readonly tabToken: number;
  readonly entry: DocumentDraftEntry | undefined;
  readonly dirty: boolean;
}

interface StagedClose {
  readonly targets: readonly CloseTarget[];
  readonly saving: boolean;
  readonly error: string | undefined;
}

export function createSprocktEditor(
  workspace: EditorWorkspace,
  options: CreateSprocktEditorOptions = {},
): SprocktEditor {
  const storage = options.storage ?? localStorage;
  const defaultLocks = typeof navigator === "undefined" ? undefined : navigator.locks;
  const locks = "locks" in options ? options.locks : defaultLocks;
  const saved = loadTabs(workspace.id);
  const tabs = createSubscribable<readonly EditorTab[]>(saved.tabs);
  const active = createSubscribable<string | undefined>(saved.active);
  const displayed = createSubscribable<string | undefined>(undefined);
  const dirty = createSubscribable(false);
  const dirtyPaths = createSubscribable<readonly string[]>([], sameStringList);
  const reveal = createSubscribable<RevealRequest | undefined>(undefined);
  const autosaveOn = createSubscribable(loadAutosaveSetting(storage));
  const quickOpen = createSubscribable(false);
  const quickOpenSeed = createSubscribable("");
  const searchOpen = createSubscribable(false);
  const searchFocus = createSubscribable(0);
  const pendingClose = createSubscribable<PendingClose | undefined>(undefined, samePendingClose);

  let stagedClose: StagedClose | undefined;
  let tabTokenSeq = 0;
  let revealSeq = 0;
  let lastOperation = 0;
  let disposed = false;
  let syncing: Promise<void> | undefined;
  let syncAgain = false;
  const handledMoves: { readonly from: string; readonly to: string }[] = [];

  const nextTabToken = () => (tabTokenSeq += 1);
  const tabTokens = new Map<string, number>();
  for (const tab of saved.tabs) tabTokens.set(tab.path, nextTabToken());

  const drafts = createDraftKeeper({
    storage,
    workspace: workspace.id,
    tab: crypto.randomUUID(),
    locks,
    renamedPath,
    now: options.now,
  });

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
      const replaced = moved === tab.path && isSameOrInside(moved, to);
      const token = replaced
        ? (incoming.get(moved) ?? nextTabToken())
        : (tabTokens.get(tab.path) ?? nextTabToken());
      next.set(moved, token);
    }
    tabTokens.clear();
    for (const [path, token] of next) tabTokens.set(path, token);
  }

  function pathForToken(token: number): string | undefined {
    for (const [path, candidate] of tabTokens) {
      if (candidate === token) return path;
    }
    return undefined;
  }

  async function saveDetachedDraft(id: DocumentId, text: string): Promise<WriteOutcome> {
    const original = originalPath(id);
    const known = new Set(
      tabs
        .getSnapshot()
        .map((tab) => tab.path)
        .concat(getOpenDocumentDraftIds(documents)),
    );
    for (;;) {
      const candidate = freeName(original, (path) => known.has(path));
      // oxlint-disable-next-line no-await-in-loop -- names are tried one after another
      const result = await workspace.files.writeDurable(candidate, text, undefined);
      if (!result.written) {
        known.add(candidate);
        continue;
      }
      if (result.durable) {
        return { written: true, nextRevision: result.nextRevision, savedDocumentId: candidate };
      }
      return {
        written: true,
        nextRevision: result.nextRevision,
        durable: false,
        durabilityError: result.durabilityError,
        savedDocumentId: candidate,
      };
    }
  }

  const documents: EditorDocumentAdapter = {
    getConflict: () => EMPTY_CONFLICT,
    async loadDocument(id) {
      const detached = isDetached(id);
      const disk = detached ? undefined : await workspace.files.readVersioned(id);
      const recovered = await drafts.recover(id, 0);
      return buildLoadedDocument(id, disk, recovered, () => drafts.settled(id));
    },
    async saveDocument(id, text, expectedRevision) {
      if (isDetached(id)) return saveDetachedDraft(id, text);
      const result = await workspace.files.writeDurable(
        id,
        text,
        expectedRevision as FilesystemVersion | undefined,
      );
      if (!result.written) {
        return {
          written: false,
          currentText: result.currentText,
          currentRevision: result.currentRevision,
        };
      }
      if (result.durable) return { written: true, nextRevision: result.nextRevision };
      return {
        written: true,
        nextRevision: result.nextRevision,
        durable: false,
        durabilityError: result.durabilityError,
      };
    },
    onDurableSave(id, savedBufferRevision) {
      drafts.settled(id, savedBufferRevision);
    },
    onDocumentReloaded(id) {
      drafts.settled(id);
    },
    onDocumentPromoted(fromId, toId) {
      handlePromotion(fromId, toId);
    },
  };

  const groupsState = createSubscribable<EditorGroupsSnapshot>(
    buildGroupSnapshot(saved.tabs, saved.active, documents),
  );

  function publishGroups(): void {
    groupsState.set(buildGroupSnapshot(tabs.getSnapshot(), active.getSnapshot(), documents));
  }

  function publishDraftState(): void {
    const shown = displayed.getSnapshot();
    const shownEntry = shown === undefined ? undefined : getDocumentDraft(documents, shown);
    dirty.set(shownEntry !== undefined && isDraftEntryDirty(shownEntry));
    const allDirty = getOpenDocumentDraftIds(documents).filter((id) => {
      const entry = getDocumentDraft(documents, id);
      return entry !== undefined && isDraftEntryDirty(entry);
    });
    dirtyPaths.set(allDirty);
    publishGroups();
    publishPendingClose();
  }

  function computePendingClose(): PendingClose | undefined {
    const staged = stagedClose;
    if (!staged) return undefined;
    const dirtyTargets = staged.targets.flatMap((target) => {
      if (!target.dirty || !target.entry) return [];
      return getDocumentDraft(documents, target.entry.documentId) === target.entry
        ? [target.entry.documentId]
        : [];
    });
    const fallbackPaths = staged.targets.flatMap((target) => {
      const path = target.entry?.documentId ?? pathForToken(target.tabToken);
      return path === undefined ? [] : [path];
    });
    const paths = dirtyTargets.length > 0 ? dirtyTargets : fallbackPaths;
    return { paths, saving: staged.saving, error: staged.error };
  }

  function publishPendingClose(): void {
    pendingClose.set(computePendingClose());
  }

  function setStagedClose(next: StagedClose | undefined): void {
    stagedClose = next;
    publishPendingClose();
  }

  function commit(nextTabs: readonly EditorTab[], nextActive: string | undefined): void {
    syncTabTokens(nextTabs);
    tabs.set(nextTabs);
    active.set(nextActive);
    saveTabs(workspace.id, { tabs: nextTabs, active: nextActive });
    publishGroups();
    publishPendingClose();
  }

  function retargetTab(from: string, to: string, current: string | undefined): string | undefined {
    const list = tabs.getSnapshot();
    const token = tabTokens.get(from);
    if (token !== undefined) {
      tabTokens.delete(from);
      tabTokens.set(to, token);
    }
    const nextTabs = list.some((tab) => tab.path === from)
      ? list.map((tab) => (tab.path === from ? { path: to, preview: false } : tab))
      : list.concat([{ path: to, preview: false }]);
    const nextActive = current === from ? to : current;
    commit(nextTabs, nextActive);
    if (displayed.getSnapshot() === from) {
      displayed.set(to);
      publishDraftState();
    }
    return nextActive;
  }

  function leaveUnsaved(mode?: "handoff"): void {
    const snapshots = getDirtyDocumentSnapshots(documents);
    const map = new Map<string, Draft>();
    const versions = new Map<string, number>();
    for (const snapshot of snapshots) {
      map.set(snapshot.documentId, { text: snapshot.text, baseText: snapshot.baseText });
      versions.set(snapshot.documentId, snapshot.bufferRevision);
    }
    drafts.leave(map, versions, mode);
  }

  function handlePromotion(fromId: DocumentId, toId: DocumentId): void {
    const entry = getDocumentDraft(documents, toId);
    if (isDetached(toId)) {
      drafts.handedOver(fromId, toId, entry?.buffer.getRevision() ?? 0);
      retargetTab(fromId, toId, active.getSnapshot());
      leaveUnsaved();
      return;
    }
    drafts.renamed(fromId, toId);
    retargetTab(fromId, toId, active.getSnapshot());
  }

  const autosave = createAutosave({
    buffers: {
      paths: () => getOpenDocumentDraftIds(documents),
      get(path) {
        const entry = getDocumentDraft(documents, path);
        if (!entry) return undefined;
        return {
          path: entry.documentId,
          dirty: isDraftEntryDirty(entry),
          conflict: entry.conflict !== undefined,
          missing: entry.missing,
        };
      },
      async save(path, canWrite) {
        if (!canWrite()) return;
        const entry = getDocumentDraft(documents, path);
        if (!entry) return;
        await persistDocumentDraft(documents, path, {
          autosave: true,
          canWrite: () =>
            !disposed &&
            autosaveOn.getSnapshot() &&
            workspace.files.writable.getSnapshot() &&
            !entry.discarded &&
            !isDetached(entry.documentId) &&
            isDraftEntryDirty(entry) &&
            entry.conflict === undefined &&
            !entry.missing,
        });
      },
    },
    enabled: () => autosaveOn.getSnapshot(),
    writable: () => workspace.files.writable.getSnapshot(),
    isDetached,
    delay: options.autosaveDelay,
    timers: options.autosaveTimers,
    onError: (error) => console.error("Saving failed", error),
  });

  const pin = (path: string) => commit(pinTab(tabs.getSnapshot(), path), active.getSnapshot());

  function onDraftEdited(path: string): void {
    const list = tabs.getSnapshot();
    if (list.some((tab) => tab.path === path)) {
      if (list.some((tab) => tab.path === path && tab.preview)) pin(path);
    } else {
      commit(list.concat([{ path, preview: false }]), active.getSnapshot());
    }
    autosave.edited();
  }

  const revoked = Promise.withResolvers<void>();
  function handleWritableChange(): void {
    if (workspace.files.writable.getSnapshot()) return;
    revoked.resolve();
    leaveUnsaved("handoff");
    drafts.release();
  }
  handleWritableChange();

  function applyRenameTabsAndRecovery(
    from: string,
    to: string,
    displaced: readonly { readonly from: DocumentId; readonly to: DocumentId }[],
  ): void {
    const follows = (path: string) => renamedPath(path, from, to) !== path;
    const shown = displayed.getSnapshot();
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
      const entry = getDocumentDraft(documents, aside.to);
      drafts.handedOver(aside.from, aside.to, entry?.buffer.getRevision() ?? 0);
      current = retargetTab(aside.from, aside.to, current);
    }
    drafts.renamed(from, to);
    const previousTabs = tabs.getSnapshot();
    renameTabTokens(previousTabs, from, to);
    commit(
      renameTabs(previousTabs, from, to),
      current === undefined ? undefined : renamedPath(current, from, to),
    );
    const movedDisplayed = displayed.getSnapshot();
    if (movedDisplayed !== undefined) {
      displayed.set(renamedPath(movedDisplayed, from, to));
    }
    publishDraftState();
    if (displaced.length > 0) leaveUnsaved();
  }

  async function moveWithLock(from: string, to: string, executeMove: () => Promise<void>): Promise<void> {
    if (!workspace.files.writable.getSnapshot()) {
      throw new Error("This workspace is open in another tab, so this tab can no longer change files.");
    }
    const handle = await Promise.race([
      lockDocumentPaths(documents, [from, to]),
      revoked.promise.then((): never => {
        throw new Error("This workspace is open in another tab, so this tab can no longer change files.");
      }),
    ]);
    try {
      await executeMove();
      handledMoves.push({ from, to });
      const reconciled = await reconcileMovedDrafts(documents, workspace.files, from, to);
      const committed = handle.commitRename(from, to, reconciled);
      applyRenameTabsAndRecovery(from, to, committed.displaced);
    } finally {
      handle.release();
    }
  }

  async function syncOneFromDisk(id: DocumentId): Promise<void> {
    if (disposed || isDetached(id)) return;
    const entryBefore = getDocumentDraft(documents, id);
    if (!entryBefore) {
      let present: boolean;
      try {
        present = (await workspace.files.size(id)) !== undefined;
      } catch {
        return;
      }
      if (disposed || present || getDocumentDraft(documents, id) !== undefined) return;
      syncDocumentDraftFromDisk(documents, id, undefined);
      return;
    }
    const revisionBefore = entryBefore.revision;
    let disk: Awaited<ReturnType<FileService["readVersioned"]>>;
    try {
      disk = await workspace.files.readVersioned(id);
    } catch {
      return;
    }
    if (disposed) return;
    const entryAfter = getDocumentDraft(documents, id);
    if (entryAfter !== entryBefore || entryAfter.discarded || entryAfter.revision !== revisionBefore) {
      return;
    }
    const loaded: LoadedDocument | undefined = disk
      ? {
          text: disk.text,
          revision: disk.version,
          byteLength: disk.byteLength,
          languageId: languageIdForPath(id) ?? undefined,
        }
      : undefined;
    const result = syncDocumentDraftFromDisk(documents, id, loaded);
    if (result === "marked-clean") drafts.settled(id);
  }

  const isActive = () => !disposed;

  function syncFromDisk(): Promise<void> {
    if (disposed) return Promise.resolve();
    if (syncing) {
      syncAgain = true;
      return syncing;
    }
    syncing = (async () => {
      try {
        do {
          syncAgain = false;
          const ids = getOpenDocumentDraftIds(documents);
          // oxlint-disable-next-line no-await-in-loop -- coalesce follow-up revisions
          await Promise.all(ids.map(syncOneFromDisk));
        } while (syncAgain && isActive());
      } finally {
        syncing = undefined;
      }
    })();
    return syncing;
  }

  function hasPendingMoveTarget(from: string, to: string): boolean {
    const follows = (path: string) => renamedPath(path, from, to) !== path;
    if (tabs.getSnapshot().some((tab) => follows(tab.path))) return true;
    return getOpenDocumentDraftIds(documents).some(follows);
  }

  function consumeHandledMove(from: string, to: string): boolean {
    const index = handledMoves.findIndex((item) => item.from === from && item.to === to);
    if (index < 0) return false;
    handledMoves.splice(index, 1);
    return true;
  }

  let externalMoveQueue = Promise.resolve();
  let pendingExternalMoves = 0;

  function applyRemovedPaths(removed: readonly string[]): boolean {
    if (disposed || removed.length === 0) return false;
    let touched = false;
    for (const id of getOpenDocumentDraftIds(documents)) {
      if (isDetached(id)) continue;
      if (removed.some((root) => isSameOrInside(id, root))) {
        syncDocumentDraftFromDisk(documents, id, undefined);
        touched = true;
      }
    }
    return touched;
  }

  function applyExternalMove(from: string, to: string): void {
    if (consumeHandledMove(from, to)) return;
    pendingExternalMoves += 1;
    externalMoveQueue = externalMoveQueue.then(async () => {
      try {
        if (disposed || !hasPendingMoveTarget(from, to)) return undefined;
        await moveWithLock(from, to, async () => {}).catch(() => {});
        return undefined;
      } finally {
        pendingExternalMoves -= 1;
      }
    });
  }

  function applyFileChange(change: FileChange): void {
    if (disposed) return;
    for (const move of change.moves) {
      if (move.operation <= lastOperation) continue;
      lastOperation = move.operation;
      applyExternalMove(move.from, move.to);
    }
    if (pendingExternalMoves > 0) {
      const removed = change.removed;
      const shouldSync = change.moves.length > 0;
      void externalMoveQueue.then(() => {
        const touchedRemoved = applyRemovedPaths(removed);
        if (shouldSync || touchedRemoved) return syncFromDisk();
        return undefined;
      });
      return;
    }
    const touchedRemoved = applyRemovedPaths(change.removed);
    if (change.moves.length > 0 || touchedRemoved) void syncFromDisk();
  }

  function closeOne(path: string, discardDraft = false): void {
    const next = closeTab(tabs.getSnapshot(), path, active.getSnapshot());
    commit(next.tabs, next.active);
    if (discardDraft) {
      discardDocumentDraft(documents, path);
      drafts.settled(path);
      return;
    }
    const entry = getDocumentDraft(documents, path);
    if (!entry || !isDraftEntryDirty(entry)) drafts.settled(path);
  }

  function currentPathOf(target: CloseTarget): string | undefined {
    const entry = target.entry;
    if (entry) {
      return getDocumentDraft(documents, entry.documentId) === entry ? entry.documentId : undefined;
    }
    const path = pathForToken(target.tabToken);
    if (path === undefined) return undefined;
    const live = getDocumentDraft(documents, path);
    return live && isDraftEntryDirty(live) ? undefined : path;
  }

  function requestClose(paths: readonly string[]): void {
    if (paths.length === 0 || stagedClose !== undefined) return;
    const openSet = new Set(tabs.getSnapshot().map((tab) => tab.path));
    const targets: CloseTarget[] = [];
    for (const path of new Set(paths)) {
      if (!openSet.has(path)) continue;
      const tabToken = tabTokens.get(path) ?? nextTabToken();
      tabTokens.set(path, tabToken);
      const entry = getDocumentDraft(documents, path);
      targets.push({ tabToken, entry, dirty: entry !== undefined && isDraftEntryDirty(entry) });
    }
    if (targets.length === 0) return;
    if (!targets.some((target) => target.dirty)) {
      for (const target of targets) {
        const path = pathForToken(target.tabToken);
        if (path !== undefined) closeOne(path, true);
      }
      return;
    }
    setStagedClose({ targets, saving: false, error: undefined });
  }

  async function saveAndCloseTarget(target: CloseTarget): Promise<string | undefined> {
    const entry = target.entry;
    if (!entry) {
      const path = currentPathOf(target);
      if (path !== undefined) closeOne(path, true);
      return undefined;
    }
    if (getDocumentDraft(documents, entry.documentId) !== entry) return undefined;
    if (isDraftEntryDirty(entry)) {
      const result = await persistDocumentDraft(documents, entry.documentId);
      if (result.status === "conflict") return EDITOR_COPY.externalChangeConflict;
      if (result.status === "failed" || (result.status === "saved" && result.durable === false)) {
        return entry.error?.message ?? EDITOR_COPY.externalChangeConflict;
      }
    }
    if (getDocumentDraft(documents, entry.documentId) !== entry) return undefined;
    if (isDraftEntryDirty(entry)) return entry.error?.message ?? EDITOR_COPY.externalChangeConflict;
    closeOne(entry.documentId, true);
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
        if (path !== undefined) closeOne(path, true);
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

  async function save(path = displayed.getSnapshot()): Promise<void> {
    if (path === undefined) return;
    const result = await persistDocumentDraft(documents, path);
    if (result.status === "failed") {
      const message = getDocumentDraft(documents, path)?.error?.message;
      if (message) throw new Error(message);
    }
  }

  async function saveAll(): Promise<void> {
    const saves = dirtyPaths.getSnapshot().map((path) => save(path));
    const outcomes = await Promise.allSettled(saves);
    const failed = outcomes.find(
      (outcome): outcome is PromiseRejectedResult => outcome.status === "rejected",
    );
    if (failed) throw failed.reason;
  }

  function open(path: string, openOptions: OpenOptions = {}): void {
    const preview = openOptions.preview ?? false;
    const list = tabs.getSnapshot();
    const previous = list.find((tab) => tab.preview && tab.path !== path);
    if (preview && previous) {
      const prevEntry = getDocumentDraft(documents, previous.path);
      if (prevEntry && isDraftEntryDirty(prevEntry)) pin(previous.path);
    }
    commit(openTab(tabs.getSnapshot(), path, { preview, after: active.getSnapshot() }), path);
    if (openOptions.line === undefined && !openOptions.focus) return;
    revealSeq += 1;
    reveal.set({
      path,
      line: openOptions.line,
      column: openOptions.column,
      focus: openOptions.focus,
      seq: revealSeq,
    });
  }

  const groups: EditorGroupAdapter = {
    groups: groupsState,
    selectTab(_groupId, tabId) {
      const found = tabs.getSnapshot().find((candidate) => candidate.path === tabId);
      open(tabId, { preview: found?.preview ?? false });
    },
    openDocument(documentId, openOptions) {
      open(documentId, {
        preview: openOptions.preview,
        line: openOptions.line,
        column: openOptions.column,
        focus: openOptions.focus.shouldFocusEditor,
      });
    },
    closeTabs(_groupId, tabIds) {
      requestClose(tabIds);
    },
    pinTab(_groupId, tabId) {
      pin(tabId);
    },
    placeTab(placement) {
      if (placement.target.kind !== "strip") return;
      const list = tabs.getSnapshot();
      const fromIndex = list.findIndex((candidate) => candidate.path === placement.tabId);
      if (fromIndex < 0) return;
      const beforeId = placement.target.beforeTabId;
      const rawTarget =
        beforeId === null ? list.length - 1 : list.findIndex((candidate) => candidate.path === beforeId);
      if (rawTarget < 0) return;
      const toIndex = beforeId !== null && fromIndex < rawTarget ? rawTarget - 1 : rawTarget;
      commit(moveTab(list, fromIndex, toIndex), active.getSnapshot());
    },
  };

  const unsubDrafts = subscribeDraftStore(documents, (event) => {
    if (disposed) return;
    if (event.kind === "edit") onDraftEdited(event.documentId);
    publishDraftState();
  });
  const unsubRevision = workspace.files.revision.subscribe(() => void syncFromDisk());
  const unsubFiles = workspace.files.subscribe(applyFileChange);
  const unsubWritable = workspace.files.writable.subscribe(handleWritableChange);
  const unsubDisplayed = displayed.subscribe(() => {
    publishDraftState();
    void autosave.flush();
  });

  async function discoverDetached(): Promise<void> {
    const detached = await drafts.recoverablePaths(isDetached);
    if (disposed || detached.length === 0) return;
    const openSet = new Set(tabs.getSnapshot().map((tab) => tab.path));
    const missing = detached.filter((path) => !openSet.has(path));
    if (missing.length > 0) {
      commit(
        tabs.getSnapshot().concat(missing.map((path) => ({ path, preview: false }))),
        active.getSnapshot() ?? missing[0],
      );
    }
    const loaded = await Promise.all(
      detached.map(async (path) => ({ path, entry: await loadDocumentDraft(documents, path) })),
    );
    if (disposed) return;
    for (const item of loaded) {
      if (item.entry?.hasBuffer) continue;
      const next = closeTab(tabs.getSnapshot(), item.path, active.getSnapshot());
      commit(next.tabs, next.active);
    }
  }
  void discoverDetached();

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    leaveUnsaved("handoff");
    unsubDrafts();
    unsubRevision();
    unsubFiles();
    unsubWritable();
    unsubDisplayed();
    autosave.dispose();
    for (const id of getOpenDocumentDraftIds(documents)) {
      discardDocumentDraft(documents, id);
    }
    drafts.release();
  }

  return {
    documents,
    groups,
    tabs,
    active,
    displayed,
    dirty,
    dirtyPaths,
    reveal,
    autosave: autosaveOn,
    quickOpen,
    quickOpenSeed,
    searchOpen,
    searchFocus,
    pendingClose,
    hasUnsaved(path) {
      const entry = getDocumentDraft(documents, path);
      return entry !== undefined && isDraftEntryDirty(entry);
    },
    open,
    close: (path) => closeOne(path, true),
    move: (from, to) => commit(moveTab(tabs.getSnapshot(), from, to), active.getSnapshot()),
    pin,
    setDisplayed(path) {
      displayed.set(path);
    },
    setAutosave(enabled) {
      autosaveOn.set(enabled);
      storeAutosaveSetting(storage, enabled);
      if (enabled) void autosave.flush();
    },
    setQuickOpen(isOpen, seed = "") {
      quickOpenSeed.set(isOpen ? seed : "");
      quickOpen.set(isOpen);
    },
    setSearchOpen(isOpen) {
      searchOpen.set(isOpen);
      if (isOpen) searchFocus.set((value) => value + 1);
    },
    requestClose,
    resolvePendingClose,
    save,
    saveAll,
    flushAutosave: () => autosave.flush(),
    pageHidden() {
      leaveUnsaved();
      return autosave.flush();
    },
    moveWithLock,
    syncFromDisk,
    dispose,
  };
}
