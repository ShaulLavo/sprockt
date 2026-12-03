import { describe, expect, test } from "bun:test";
import { createSubscribable } from "@shaulavo/workbench/core";
import {
  getDocumentDraft,
  isDraftEntryDirty,
  loadDocumentDraft,
  lockDocumentPaths,
  persistDocumentDraft,
  resolveDocumentConflict,
  subscribeDocumentDraft,
} from "@shaulavo/workbench/editor";
import { createAnchorSelection, createSelectionSet } from "@singapore-editor/core";
import type { FilesystemVersion } from "@waffle-os/runtime";
import type { DurableWriteResult, FileChange } from "../files/service";
import {
  adjacentTab,
  closeTab,
  createSprocktEditor,
  freeName,
  isDetached,
  moveTab,
  openTab,
  originalPath,
  pinTab,
  renamedPath,
  renameTabs,
  tabsToClose,
  type EditorWorkspace,
  type SprocktEditor,
} from "./adapter";
import { draftKey, draftsLeftFor, leaveForRecovery } from "./recovery";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    get length() {
      return map.size;
    },
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

function editDraft(editor: SprocktEditor, path: string, nextText: string): void {
  const entry = getDocumentDraft(editor.documents, path);
  if (!entry) throw new Error(`missing draft ${path}`);
  const snap = entry.buffer.getSnapshot();
  entry.buffer.applyEdits(createSelectionSet([createAnchorSelection(snap, 0, snap.length)]), [
    { from: 0, to: snap.length, text: nextText },
  ]);
}

function makeWorkspace(initial: Record<string, string>) {
  let seq = 0;
  const nextVersion = () => `1:${(seq += 1)}` as FilesystemVersion;
  const disk = new Map<string, { text: string; version: FilesystemVersion }>(
    Object.entries(initial).map(([path, text]) => [path, { text, version: nextVersion() }]),
  );
  const revision = createSubscribable(0);
  const writable = createSubscribable(true);
  const listeners = new Set<(change: FileChange) => void>();
  let nextWriteMode: "durable" | "checkpoint-fail" | "owner-lost" = "durable";
  let failReadFor: string | undefined;
  let holdRead: (() => Promise<void>) | undefined;
  let holdWrite: Promise<void> | undefined;
  let onWriteHeld: (() => void) | undefined;

  const files: EditorWorkspace["files"] = {
    revision,
    writable,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async size(path) {
      if (failReadFor === path) throw new Error("Simulated read error");
      const item = disk.get(path);
      return item ? new TextEncoder().encode(item.text).length : undefined;
    },
    async readVersioned(path) {
      if (failReadFor === path) throw new Error("Simulated read error");
      const item = disk.get(path);
      if (holdRead) {
        const wait = holdRead;
        holdRead = undefined;
        await wait();
      }
      if (!item) return undefined;
      return {
        text: item.text,
        version: item.version,
        byteLength: new TextEncoder().encode(item.text).length,
      };
    },
    async writeDurable(path, content, expectedVersion): Promise<DurableWriteResult> {
      if (holdWrite) {
        onWriteHeld?.();
        await holdWrite;
      }
      if (nextWriteMode === "owner-lost") {
        nextWriteMode = "durable";
        throw new Error("OWNER_LOST");
      }
      const current = disk.get(path);
      if (expectedVersion === undefined) {
        if (current) {
          return { written: false, currentText: current.text, currentRevision: current.version };
        }
      } else if (!current || current.version !== expectedVersion) {
        return { written: false, currentText: current?.text, currentRevision: current?.version };
      }
      const version = nextVersion();
      disk.set(path, { text: content, version });
      if (nextWriteMode === "checkpoint-fail") {
        nextWriteMode = "durable";
        return {
          written: true,
          nextRevision: version,
          durable: false,
          durabilityError: "QuotaExceededError",
        };
      }
      return { written: true, nextRevision: version, durable: true };
    },
  };

  return {
    id: `ws-adapter-${crypto.randomUUID()}`,
    files,
    disk,
    writable,
    revision,
    setWriteMode(mode: "durable" | "checkpoint-fail" | "owner-lost") {
      nextWriteMode = mode;
    },
    setFailReadFor(path: string | undefined) {
      failReadFor = path;
    },
    setHoldRead(fn: (() => Promise<void>) | undefined) {
      holdRead = fn;
    },
    /** Holds every write on `promise`; `onHeld` runs as each held write starts waiting. */
    setHoldWrite(promise: Promise<void> | undefined, onHeld?: () => void) {
      holdWrite = promise;
      onWriteHeld = onHeld;
    },
    emitChange(change: FileChange) {
      for (const listener of listeners) listener(change);
    },
    setDisk(path: string, text: string) {
      disk.set(path, { text, version: nextVersion() });
    },
    deleteDisk(path: string) {
      disk.delete(path);
    },
  };
}

describe("tab and path helpers", () => {
  test("pure tab list and detached path operations", () => {
    expect(isDetached("\0displaced:1/a.ts")).toBe(true);
    expect(isDetached("\0displaced:2/src/a.ts")).toBe(true);
    expect(isDetached("src/a.ts")).toBe(false);
    expect(originalPath("\0displaced:1/src/a.ts")).toBe("src/a.ts");
    expect(originalPath("src/a.ts")).toBe("src/a.ts");

    const taken = new Set(["dir/a (draft).txt"]);
    expect(freeName("dir/a.txt", (p) => taken.has(p))).toBe("dir/a (draft 2).txt");
    expect(renamedPath("docs/a.ts", "docs", "guide")).toBe("guide/a.ts");
    expect(renamedPath("docs-extra/a.ts", "docs", "guide")).toBe("docs-extra/a.ts");

    let tabs = openTab([], "a.ts", { preview: true });
    tabs = openTab(tabs, "b.ts", { preview: true });
    expect(tabs).toEqual([{ path: "b.ts", preview: true }]);
    tabs = pinTab(tabs, "b.ts");
    tabs = openTab(tabs, "c.ts", { preview: false, after: "b.ts" });
    expect(tabs).toEqual([
      { path: "b.ts", preview: false },
      { path: "c.ts", preview: false },
    ]);
    expect(moveTab(tabs, 1, 0).map((t) => t.path)).toEqual(["c.ts", "b.ts"]);
    expect(renameTabs(tabs, "b.ts", "b2.ts").map((t) => t.path)).toEqual(["b2.ts", "c.ts"]);
    expect(adjacentTab(tabs, "b.ts", 1)?.path).toBe("c.ts");
    expect(tabsToClose(tabs, "others", "b.ts", () => false)).toEqual(["c.ts"]);
    expect(closeTab(tabs, "b.ts", "b.ts")).toEqual({
      tabs: [{ path: "c.ts", preview: false }],
      active: "c.ts",
    });
  });
});

describe("createSprocktEditor durable save, recovery, move lock, and close contracts", () => {
  test("a revoked editor cannot leave a recovered draft again after the new owner discards it", async () => {
    const ws = makeWorkspace({ "a.ts": "v1" });
    const storage = memoryStorage();
    const old = createSprocktEditor(ws, { storage, locks: undefined });
    const next = createSprocktEditor(
      { ...ws, files: { ...ws.files, writable: createSubscribable(true) } },
      { storage, locks: undefined },
    );
    try {
      old.setAutosave(false);
      next.setAutosave(false);
      await loadDocumentDraft(old.documents, "a.ts");
      editDraft(old, "a.ts", "unsaved");
      ws.writable.set(false);

      await loadDocumentDraft(next.documents, "a.ts");
      expect(next.hasUnsaved("a.ts")).toBe(true);
      next.close("a.ts");
      expect(draftsLeftFor(storage, ws.id, "a.ts")).toEqual([]);

      old.dispose();
      expect(draftsLeftFor(storage, ws.id, "a.ts")).toEqual([]);
    } finally {
      old.dispose();
      next.dispose();
    }
  });

  test("checkpoint failure advances revision without self-conflict and preserves dirty recovery until durable retry", async () => {
    const ws = makeWorkspace({ "a.ts": "v1" });
    const storage = memoryStorage();
    const editor = createSprocktEditor(ws, { storage, locks: undefined });
    try {
      editor.setAutosave(false);
      editor.open("a.ts");
      const entry = await loadDocumentDraft(editor.documents, "a.ts");
      expect(entry).toBeDefined();
      editDraft(editor, "a.ts", "v2");

      ws.setWriteMode("checkpoint-fail");
      const first = await persistDocumentDraft(editor.documents, "a.ts");
      expect(first).toEqual({ status: "saved", durable: false });
      expect(isDraftEntryDirty(entry!)).toBe(true);
      expect(entry!.unconfirmed).toBe(true);
      expect(entry!.revision).toBe(ws.disk.get("a.ts")!.version);
      expect(entry!.error?.message).toBe("QuotaExceededError");

      // Retry save succeeds via CAS against the applied revision with zero self-conflict.
      const retry = await persistDocumentDraft(editor.documents, "a.ts");
      expect(retry).toEqual({ status: "saved" });
      expect(isDraftEntryDirty(entry!)).toBe(false);
      expect(entry!.error).toBeUndefined();
    } finally {
      editor.dispose();
    }
  });

  test("OWNER_LOST rejects without mutating revision and keeps recovery drafts intact", async () => {
    const ws = makeWorkspace({ "a.ts": "v1" });
    const storage = memoryStorage();
    const editor = createSprocktEditor(ws, { storage, locks: undefined });
    try {
      editor.setAutosave(false);
      const entry = await loadDocumentDraft(editor.documents, "a.ts");
      const initialRev = entry!.revision;
      editDraft(editor, "a.ts", "v2");
      await editor.pageHidden();
      expect(storage.map.size).toBeGreaterThan(0);

      ws.setWriteMode("owner-lost");
      await expect(editor.save("a.ts")).rejects.toThrow("OWNER_LOST");
      expect(entry!.revision).toBe(initialRev);
      expect(isDraftEntryDirty(entry!)).toBe(true);
      expect(storage.map.size).toBeGreaterThan(0);
    } finally {
      editor.dispose();
    }
  });

  test("checkpoint-accurate recovery cleanup preserves newer edits typed while save was in flight", async () => {
    const ws = makeWorkspace({ "a.ts": "v1" });
    const storage = memoryStorage();
    const editor = createSprocktEditor(ws, { storage, locks: undefined });
    try {
      editor.setAutosave(false);
      await loadDocumentDraft(editor.documents, "a.ts");
      editDraft(editor, "a.ts", "v2");

      const gate = Promise.withResolvers<void>();
      ws.setHoldWrite(gate.promise);
      const saving = editor.save("a.ts");
      await Promise.resolve();

      // User types a newer edit and leaves recovery while save(v2) is still in flight.
      editDraft(editor, "a.ts", "v3");
      await editor.pageHidden();
      const keysBefore = Array.from(storage.map.keys()).filter((k) => k.startsWith("sprockt:recovery:v2:"));
      expect(keysBefore).toHaveLength(1);

      ws.setHoldWrite(undefined);
      gate.resolve();
      await saving;

      // Newer recovery entry (for v3) must remain because v2 did not cover v3.
      const keysAfterFirst = Array.from(storage.map.keys()).filter((k) =>
        k.startsWith("sprockt:recovery:v2:"),
      );
      expect(keysAfterFirst).toHaveLength(1);

      // Saving v3 durably clears the recovery entry.
      await editor.save("a.ts");
      const keysAfterSecond = Array.from(storage.map.keys()).filter((k) =>
        k.startsWith("sprockt:recovery:v2:"),
      );
      expect(keysAfterSecond).toHaveLength(0);
    } finally {
      editor.dispose();
    }
  });

  test("v2 recovery handles absent disk file (missing, no conflict) and differing disk text (conflict)", async () => {
    const ws = makeWorkspace({ "changed.ts": "disk-v2" });
    const storage = memoryStorage();
    leaveForRecovery(
      storage,
      ws.id,
      "gone-tab",
      new Map([
        ["deleted.ts", { text: "rescued", baseText: "old" }],
        ["changed.ts", { text: "mine", baseText: "disk-v1" }],
      ]),
    );
    const editor = createSprocktEditor(ws, { storage, locks: undefined });
    try {
      editor.setAutosave(false);

      // Absent on disk -> missing = true, conflict = undefined, dirty = true, explicit Save recreates it.
      const deletedEntry = await loadDocumentDraft(editor.documents, "deleted.ts");
      expect(deletedEntry?.missing).toBe(true);
      expect(deletedEntry?.conflict).toBeUndefined();
      expect(deletedEntry?.hasBuffer).toBe(true);
      expect(isDraftEntryDirty(deletedEntry!)).toBe(true);
      expect(deletedEntry?.buffer.materializeFullText()).toBe("rescued");

      await editor.save("deleted.ts");
      expect(ws.disk.get("deleted.ts")?.text).toBe("rescued");
      expect(deletedEntry?.missing).toBe(false);
      expect(isDraftEntryDirty(deletedEntry!)).toBe(false);

      // Differing disk -> missing = false, conflict set; Take Theirs clears recovery.
      const changedEntry = await loadDocumentDraft(editor.documents, "changed.ts");
      expect(changedEntry?.missing).toBe(false);
      expect(changedEntry?.conflict?.diskText).toBe("disk-v2");
      const res = await resolveDocumentConflict(
        editor.documents,
        "changed.ts",
        changedEntry!.conflict!,
        "take-theirs",
      );
      expect(res).toEqual({ status: "reloaded" });
      expect(changedEntry?.buffer.materializeFullText()).toBe("disk-v2");
      expect(storage.getItem(draftKey(ws.id, "changed.ts", "gone-tab"))).toBeNull();
    } finally {
      editor.dispose();
    }
  });

  test("detached draft promotes on save even on durable:false so Retry Save does not create a second sibling", async () => {
    const ws = makeWorkspace({ "a.ts": "A", "b.ts": "B", "b (draft).ts": "occupied" });
    const storage = memoryStorage();
    const editor = createSprocktEditor(ws, { storage, locks: undefined });
    try {
      editor.setAutosave(false);
      editor.open("a.ts");
      editor.open("b.ts");
      await loadDocumentDraft(editor.documents, "a.ts");
      await loadDocumentDraft(editor.documents, "b.ts");
      editDraft(editor, "b.ts", "B-unsaved");

      await editor.moveWithLock("a.ts", "b.ts", async () => {
        ws.setDisk("b.ts", "A");
        ws.deleteDisk("a.ts");
      });
      const detached = editor.tabs.getSnapshot().find((t) => isDetached(t.path));
      expect(detached).toBeDefined();

      // First save picks "b (draft 2).ts" (skipping occupied "b (draft).ts") and hits checkpoint failure.
      ws.setWriteMode("checkpoint-fail");
      const first = await persistDocumentDraft(editor.documents, detached!.path);
      expect(first).toEqual({ status: "saved", durable: false, documentId: "b (draft 2).ts" });
      expect(editor.tabs.getSnapshot().some((t) => t.path === "b (draft 2).ts")).toBe(true);
      expect(ws.disk.get("b (draft 2).ts")?.text).toBe("B-unsaved");

      // Retry Save runs CAS against "b (draft 2).ts" — never creates "b (draft 3).ts".
      const retry = await persistDocumentDraft(editor.documents, "b (draft 2).ts");
      expect(retry).toEqual({ status: "saved" });
      expect(ws.disk.has("b (draft 3).ts")).toBe(false);
      expect(editor.hasUnsaved("b (draft 2).ts")).toBe(false);
    } finally {
      editor.dispose();
    }
  });

  test("revocation while a move waits for an in-flight save leaves no lock behind", async () => {
    const ws = makeWorkspace({ "a.ts": "v1" });
    const editor = createSprocktEditor(ws, { storage: memoryStorage(), locks: undefined });
    try {
      editor.setAutosave(false);
      await loadDocumentDraft(editor.documents, "a.ts");
      editDraft(editor, "a.ts", "v2");
      const gate = Promise.withResolvers<void>();
      const writing = Promise.withResolvers<void>();
      ws.setHoldWrite(gate.promise, writing.resolve);
      const saving = persistDocumentDraft(editor.documents, "a.ts");
      await writing.promise;
      let moved = false;
      // The save is in flight, so the move reserves its paths and waits for it to drain.
      const move = editor.moveWithLock("a.ts", "b.ts", async () => {
        moved = true;
      });
      ws.writable.set(false);
      await expect(move).rejects.toThrow("open in another tab");
      gate.resolve();
      ws.setHoldWrite(undefined);
      await saving;
      expect(moved).toBe(false);
      // The abandoned acquisition reserved nothing: an overlapping lock is granted (a stranded
      // reservation hangs here until the test times out).
      (await lockDocumentPaths(editor.documents, ["a.ts"])).release();
    } finally {
      editor.dispose();
    }
  });

  test("moveWithLock reconciles unchanged, guest-edited conflict, guest-unlinked missing, and read-error destinations", async () => {
    const ws = makeWorkspace({
      "ok/f.ts": "same",
      "edit/f.ts": "before",
      "gone/f.ts": "kept",
      "err/f.ts": "base",
    });
    const editor = createSprocktEditor(ws, { storage: memoryStorage(), locks: undefined });
    try {
      editor.setAutosave(false);
      const paths = ["ok/f.ts", "edit/f.ts", "gone/f.ts", "err/f.ts"];
      for (const p of paths) editor.open(p);
      await Promise.all(paths.map((p) => loadDocumentDraft(editor.documents, p)));

      // 1. Unchanged destination advances revision to new Waffle version.
      await editor.moveWithLock("ok", "ok2", async () => {
        ws.deleteDisk("ok/f.ts");
        ws.setDisk("ok2/f.ts", "same");
      });
      expect(getDocumentDraft(editor.documents, "ok2/f.ts")?.revision).toBe(ws.disk.get("ok2/f.ts")!.version);
      expect(getDocumentDraft(editor.documents, "ok2/f.ts")?.conflict).toBeUndefined();

      // 2. Concurrent guest write before move surfaces conflict at new path.
      await editor.moveWithLock("edit", "edit2", async () => {
        ws.deleteDisk("edit/f.ts");
        ws.setDisk("edit2/f.ts", "guest-wrote");
      });
      expect(getDocumentDraft(editor.documents, "edit2/f.ts")?.conflict?.diskText).toBe("guest-wrote");

      // 3. Concurrent guest unlink after move commits rename to new path with missing=true, dirty=true.
      await editor.moveWithLock("gone", "gone2", async () => {
        ws.deleteDisk("gone/f.ts");
      });
      const goneEntry = getDocumentDraft(editor.documents, "gone2/f.ts");
      expect(goneEntry?.missing).toBe(true);
      expect(goneEntry?.revision).toBeUndefined();
      expect(isDraftEntryDirty(goneEntry!)).toBe(true);

      // 4. Unexpected read error commits rename to new path with needsReconciliation=true.
      ws.setFailReadFor("err2/f.ts");
      await editor.moveWithLock("err", "err2", async () => {
        ws.deleteDisk("err/f.ts");
        ws.setDisk("err2/f.ts", "base");
      });
      const errEntry = getDocumentDraft(editor.documents, "err2/f.ts");
      expect(errEntry?.needsReconciliation).toBe(true);
      expect(errEntry?.error?.message).toBe("Simulated read error");
    } finally {
      editor.dispose();
    }
  });

  test("confirmed discard disposes draft and recovery so reopening reads fresh disk text", async () => {
    const ws = makeWorkspace({ "a.ts": "disk-1" });
    const storage = memoryStorage();
    const editor = createSprocktEditor(ws, { storage, locks: undefined });
    try {
      editor.setAutosave(false);
      editor.open("a.ts");
      await loadDocumentDraft(editor.documents, "a.ts");
      editDraft(editor, "a.ts", "unsaved");
      await editor.pageHidden();

      editor.requestClose(["a.ts"]);
      expect(editor.pendingClose.getSnapshot()?.paths).toEqual(["a.ts"]);
      await editor.resolvePendingClose("discard");

      expect(editor.tabs.getSnapshot()).toEqual([]);
      expect(getDocumentDraft(editor.documents, "a.ts")).toBeUndefined();
      ws.setDisk("a.ts", "disk-2");
      const reopened = await loadDocumentDraft(editor.documents, "a.ts");
      expect(reopened?.buffer.materializeFullText()).toBe("disk-2");
      expect(isDraftEntryDirty(reopened!)).toBe(false);
    } finally {
      editor.dispose();
    }
  });

  test("stale revision reads never overwrite reopened saved drafts and read errors never mark drafts missing", async () => {
    const ws = makeWorkspace({ "a.ts": "v1" });
    const editor = createSprocktEditor(ws, { storage: memoryStorage(), locks: undefined });
    const unsub = subscribeDocumentDraft(editor.documents, "a.ts", () => {});
    try {
      editor.setAutosave(false);
      editor.open("a.ts");
      await loadDocumentDraft(editor.documents, "a.ts");

      // Hold a sync read that captured v1, then close, reopen, and save v2 before releasing the stale read.
      const releaseStaleRead = Promise.withResolvers<void>();
      ws.setHoldRead(() => releaseStaleRead.promise);
      ws.revision.set(ws.revision.getSnapshot() + 1);
      await Promise.resolve();

      editor.requestClose(["a.ts"]);
      editor.open("a.ts");
      await loadDocumentDraft(editor.documents, "a.ts");
      editDraft(editor, "a.ts", "v2");
      expect(await persistDocumentDraft(editor.documents, "a.ts")).toEqual({ status: "saved" });
      const savedRevision = getDocumentDraft(editor.documents, "a.ts")?.revision;

      releaseStaleRead.resolve();
      await Promise.resolve();
      await Promise.resolve();
      const afterStale = getDocumentDraft(editor.documents, "a.ts");
      expect(afterStale?.buffer.materializeFullText()).toBe("v2");
      expect(afterStale?.revision).toBe(savedRevision);

      // A transient read error preserves current draft state instead of marking it missing.
      ws.setFailReadFor("a.ts");
      ws.revision.set(ws.revision.getSnapshot() + 1);
      await Promise.resolve();
      await Promise.resolve();
      const afterError = getDocumentDraft(editor.documents, "a.ts");
      expect(afterError?.missing).toBe(false);
      expect(afterError?.revision).toBe(savedRevision);
    } finally {
      unsub();
      editor.dispose();
    }
  });

  test("batched external renames a -> b -> c move the open tab and draft all the way to c", async () => {
    const ws = makeWorkspace({ "a.ts": "hello" });
    const editor = createSprocktEditor(ws, { storage: memoryStorage(), locks: undefined });
    try {
      editor.setAutosave(false);
      editor.open("a.ts");
      await loadDocumentDraft(editor.documents, "a.ts");

      ws.deleteDisk("a.ts");
      ws.setDisk("c.ts", "hello");
      ws.emitChange({
        paths: ["a.ts", "b.ts", "c.ts"],
        removed: [],
        moves: [
          { operation: 1, from: "a.ts", to: "b.ts" },
          { operation: 2, from: "b.ts", to: "c.ts" },
        ],
        reset: false,
      });

      for (let i = 0; i < 20; i += 1) {
        // oxlint-disable-next-line no-await-in-loop
        await Promise.resolve();
      }
      expect(editor.tabs.getSnapshot().map((tab) => tab.path)).toEqual(["c.ts"]);
      expect(editor.active.getSnapshot()).toBe("c.ts");
      const moved = getDocumentDraft(editor.documents, "c.ts");
      expect(moved).toBeDefined();
      expect(moved?.missing).toBe(false);
      expect(moved?.buffer.materializeFullText()).toBe("hello");
    } finally {
      editor.dispose();
    }
  });

  test("closing a tab after undoing an edit whose save is in flight prompts and saves the undone text", async () => {
    const ws = makeWorkspace({ "a.ts": "a" });
    const editor = createSprocktEditor(ws, { storage: memoryStorage(), locks: undefined });
    const unsub = subscribeDocumentDraft(editor.documents, "a.ts", () => {});
    try {
      editor.setAutosave(false);
      editor.open("a.ts");
      await loadDocumentDraft(editor.documents, "a.ts");
      editDraft(editor, "a.ts", "ab");

      const releaseFirstWrite = Promise.withResolvers<void>();
      ws.setHoldWrite(releaseFirstWrite.promise);
      const firstSave = persistDocumentDraft(editor.documents, "a.ts");
      await Promise.resolve();
      await Promise.resolve();

      // Undo back to the prior disk text while "ab" is still writing to disk.
      getDocumentDraft(editor.documents, "a.ts")!.buffer.undo();
      expect(getDocumentDraft(editor.documents, "a.ts")!.buffer.materializeFullText()).toBe("a");

      editor.requestClose(["a.ts"]);
      expect(editor.pendingClose.getSnapshot()?.paths).toEqual(["a.ts"]);
      expect(editor.tabs.getSnapshot().map((tab) => tab.path)).toEqual(["a.ts"]);

      ws.setHoldWrite(undefined);
      releaseFirstWrite.resolve();
      await firstSave;
      expect(ws.disk.get("a.ts")?.text).toBe("ab");

      await editor.resolvePendingClose("save");
      expect(ws.disk.get("a.ts")?.text).toBe("a");
      expect(editor.tabs.getSnapshot()).toEqual([]);
    } finally {
      unsub();
      editor.dispose();
    }
  });

  test("a queued autosave behind a move lock skips writing if autosave is disabled before the lock releases", async () => {
    const ws = makeWorkspace({ "a.ts": "base", "other.ts": "other" });
    let pendingTimer: (() => void) | undefined;
    const editor = createSprocktEditor(ws, {
      storage: memoryStorage(),
      locks: undefined,
      autosaveDelay: 100,
      autosaveTimers: {
        set(fn) {
          pendingTimer = fn;
          return 1 as unknown as ReturnType<typeof setTimeout>;
        },
        clear() {
          pendingTimer = undefined;
        },
      },
    });
    const unsub = subscribeDocumentDraft(editor.documents, "a.ts", () => {});
    try {
      editor.setAutosave(true);
      editor.open("a.ts");
      await loadDocumentDraft(editor.documents, "a.ts");
      editDraft(editor, "a.ts", "edited");

      const releaseMove = Promise.withResolvers<void>();
      const moving = editor.moveWithLock("a.ts", "a.ts", async () => {
        await releaseMove.promise;
      });
      await Promise.resolve();
      await Promise.resolve();

      // Fire autosave while the move lock is held so persistDocumentDraft queues behind the lock.
      expect(pendingTimer).toBeDefined();
      pendingTimer?.();
      await Promise.resolve();
      await Promise.resolve();

      // Disable autosave before releasing the move lock.
      editor.setAutosave(false);
      releaseMove.resolve();
      await moving;
      await Promise.resolve();
      await Promise.resolve();

      expect(ws.disk.get("a.ts")?.text).toBe("base");
    } finally {
      unsub();
      editor.dispose();
    }
  });

  test("queued autosave follows a background tab rename instead of skipping the write", async () => {
    const ws = makeWorkspace({ "a.ts": "base", "other.ts": "other" });
    const editor = createSprocktEditor(ws, { storage: memoryStorage(), locks: undefined });
    const unsubA = subscribeDocumentDraft(editor.documents, "a.ts", () => {});
    const unsubB = subscribeDocumentDraft(editor.documents, "b.ts", () => {});
    try {
      editor.setAutosave(true);
      editor.open("other.ts");
      editor.open("a.ts");
      await loadDocumentDraft(editor.documents, "a.ts");
      await loadDocumentDraft(editor.documents, "other.ts");
      editDraft(editor, "a.ts", "edited");

      const releaseMove = Promise.withResolvers<void>();
      const moving = editor.moveWithLock("a.ts", "b.ts", async () => {
        await releaseMove.promise;
        ws.deleteDisk("a.ts");
        ws.setDisk("b.ts", "base");
      });
      await Promise.resolve();
      await Promise.resolve();

      // Switching displayed tabs triggers autosave.flush() while the rename lock is held.
      editor.setDisplayed("other.ts");
      await Promise.resolve();
      await Promise.resolve();

      releaseMove.resolve();
      await moving;
      for (let i = 0; i < 20; i += 1) {
        // oxlint-disable-next-line no-await-in-loop
        await Promise.resolve();
      }

      expect(ws.disk.get("b.ts")?.text).toBe("edited");
      expect(editor.hasUnsaved("b.ts")).toBe(false);
    } finally {
      unsubA();
      unsubB();
      editor.dispose();
    }
  });

  test("deleting and recreating an open file in one batch reloads the recreated text and clears missing", async () => {
    const ws = makeWorkspace({ "a.ts": "old" });
    const editor = createSprocktEditor(ws, { storage: memoryStorage(), locks: undefined });
    const unsub = subscribeDocumentDraft(editor.documents, "a.ts", () => {});
    try {
      editor.setAutosave(false);
      editor.open("a.ts");
      await loadDocumentDraft(editor.documents, "a.ts");

      // Simulate a single batch where remove + write happened: revision starts a read, then removed hint fires.
      ws.setDisk("a.ts", "recreated");
      ws.revision.set(ws.revision.getSnapshot() + 1);
      ws.emitChange({ paths: ["a.ts"], removed: ["a.ts"], moves: [], reset: false });

      for (let i = 0; i < 20; i += 1) {
        // oxlint-disable-next-line no-await-in-loop
        await Promise.resolve();
      }
      const entry = getDocumentDraft(editor.documents, "a.ts");
      expect(entry?.missing).toBe(false);
      expect(entry?.buffer.materializeFullText()).toBe("recreated");
      expect(entry?.revision).toBe(ws.disk.get("a.ts")?.version);
    } finally {
      unsub();
      editor.dispose();
    }
  });
});
