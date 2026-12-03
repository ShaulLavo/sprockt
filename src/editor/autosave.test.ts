import { expect, test } from "bun:test";
import { createSubscribable, isDetachedDocumentId } from "@shaulavo/workbench/core";
import {
  getDocumentDraft,
  isDraftEntryDirty,
  loadDocumentDraft,
  lockDocumentPaths,
  subscribeDocumentDraft,
} from "@shaulavo/workbench/editor";
import { createAnchorSelection, createSelectionSet } from "@singapore-editor/core";
import type { FilesystemVersion } from "@waffle-os/runtime";
import type { DurableWriteResult, FileChange } from "../files/service";
import { createSprocktEditor, type EditorWorkspace, type SprocktEditor } from "./adapter";
import {
  AUTOSAVE_SETTING_KEY,
  loadAutosaveSetting,
  storeAutosaveSetting,
  type AutosaveTimers,
} from "./autosave";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

function memoryWorkspace(initial: Record<string, string>, writableInitial = true) {
  let versionSeq = 0;
  const nextVersion = () => `1:${(versionSeq += 1)}` as FilesystemVersion;
  const disk = new Map<string, { text: string; version: FilesystemVersion }>(
    Object.entries(initial).map(([path, text]) => [path, { text, version: nextVersion() }]),
  );
  const writes: string[] = [];
  const hold: { gate: Promise<void> | undefined } = { gate: undefined };
  const revision = createSubscribable(0);
  const writable = createSubscribable(writableInitial);
  const listeners = new Set<(change: FileChange) => void>();

  const files: EditorWorkspace["files"] = {
    revision,
    writable,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async size(path) {
      const item = disk.get(path);
      return item ? new TextEncoder().encode(item.text).length : undefined;
    },
    async readVersioned(path) {
      const item = disk.get(path);
      if (!item) return undefined;
      return {
        text: item.text,
        version: item.version,
        byteLength: new TextEncoder().encode(item.text).length,
      };
    },
    async writeDurable(path, content, expectedVersion): Promise<DurableWriteResult> {
      const current = disk.get(path);
      if (expectedVersion === undefined) {
        if (current) {
          return { written: false, currentText: current.text, currentRevision: current.version };
        }
      } else if (!current || current.version !== expectedVersion) {
        return { written: false, currentText: current?.text, currentRevision: current?.version };
      }
      writes.push(path);
      if (hold.gate) await hold.gate;
      const version = nextVersion();
      disk.set(path, { text: content, version });
      return { written: true, nextRevision: version, durable: true };
    },
  };

  return {
    id: `ws-autosave-${crypto.randomUUID()}`,
    files,
    disk,
    writes,
    hold,
    writable,
    setDisk(path: string, text: string) {
      disk.set(path, { text, version: nextVersion() });
    },
    deleteDisk(path: string) {
      disk.delete(path);
    },
    emitChange(change: Partial<FileChange>) {
      const full: FileChange = {
        paths: change.paths ?? [],
        reset: change.reset ?? false,
        moves: change.moves ?? [],
        removed: change.removed ?? [],
      };
      for (const listener of listeners) listener(full);
    },
  };
}

function manualTimers() {
  let now = 0;
  const pending = new Map<number, { at: number; run: () => void }>();
  let next = 0;
  const timers: AutosaveTimers = {
    set(run, delay) {
      next += 1;
      pending.set(next, { at: now + delay, run });
      return next;
    },
    clear: (handle) => pending.delete(handle as number),
  };
  return {
    timers,
    count: () => pending.size,
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of pending) {
        if (timer.at > now) continue;
        pending.delete(id);
        timer.run();
      }
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function setUp(initial: Record<string, string>, settings: { enabled?: boolean; writable?: boolean } = {}) {
  const ws = memoryWorkspace(initial, settings.writable ?? true);
  const clock = manualTimers();
  const storage = memoryStorage();
  if (settings.enabled === false) storeAutosaveSetting(storage, false);
  const editor = createSprocktEditor(ws, {
    storage,
    locks: undefined,
    autosaveTimers: clock.timers,
  });
  return { ws, clock, editor };
}

function type(editor: SprocktEditor, path: string, text: string): void {
  const entry = getDocumentDraft(editor.documents, path);
  if (!entry) throw new Error(`${path} is not open`);
  const snap = entry.buffer.getSnapshot();
  entry.buffer.applyEdits(createSelectionSet([createAnchorSelection(snap, snap.length, snap.length)]), [
    { from: snap.length, to: snap.length, text },
  ]);
}

test("an edit is saved once a second has passed since the last keystroke", async () => {
  const { ws, clock, editor } = setUp({ "a.txt": "one" });
  try {
    await loadDocumentDraft(editor.documents, "a.txt");
    type(editor, "a.txt", " t");
    clock.advance(600);
    type(editor, "a.txt", "wo");
    clock.advance(600);
    await settle();
    expect(ws.disk.get("a.txt")?.text).toBe("one");
    expect(editor.hasUnsaved("a.txt")).toBe(true);
    clock.advance(400);
    await settle();
    expect(ws.disk.get("a.txt")?.text).toBe("one two");
    expect(ws.writes).toEqual(["a.txt"]);
    expect(editor.hasUnsaved("a.txt")).toBe(false);
  } finally {
    editor.dispose();
  }
});

test("a flush saves every unsaved draft at once and cancels the pending wait", async () => {
  const { ws, clock, editor } = setUp({ "a.txt": "A", "b.txt": "B", "c.txt": "C" });
  try {
    await loadDocumentDraft(editor.documents, "a.txt");
    await loadDocumentDraft(editor.documents, "b.txt");
    await loadDocumentDraft(editor.documents, "c.txt");
    type(editor, "a.txt", "1");
    type(editor, "b.txt", "2");
    expect(clock.count()).toBe(1);
    await editor.flushAutosave();
    expect(ws.disk.get("a.txt")?.text).toBe("A1");
    expect(ws.disk.get("b.txt")?.text).toBe("B2");
    expect(ws.writes.toSorted()).toEqual(["a.txt", "b.txt"]);
    expect(clock.count()).toBe(0);
  } finally {
    editor.dispose();
  }
});

test("reloading a clean draft from disk is not an edit and starts no save", async () => {
  const { ws, clock, editor } = setUp({ "a.txt": "A" });
  try {
    await loadDocumentDraft(editor.documents, "a.txt");
    ws.setDisk("a.txt", "A from the shell");
    await editor.syncFromDisk();
    expect(getDocumentDraft(editor.documents, "a.txt")?.buffer.materializeFullText()).toBe(
      "A from the shell",
    );
    expect(clock.count()).toBe(0);
    expect(ws.writes).toEqual([]);
  } finally {
    editor.dispose();
  }
});

test("a conflict is never resolved by autosave: the disk keeps the other change", async () => {
  const { ws, clock, editor } = setUp({ "a.txt": "A" });
  try {
    await loadDocumentDraft(editor.documents, "a.txt");
    type(editor, "a.txt", " mine");
    ws.setDisk("a.txt", "A from the shell");
    await editor.syncFromDisk();
    expect(getDocumentDraft(editor.documents, "a.txt")?.conflict?.diskText).toBe("A from the shell");
    clock.advance(1000);
    await settle();
    await editor.flushAutosave();
    type(editor, "a.txt", " more");
    clock.advance(1000);
    await settle();
    expect(ws.writes).toEqual([]);
    expect(ws.disk.get("a.txt")?.text).toBe("A from the shell");
    expect(getDocumentDraft(editor.documents, "a.txt")?.buffer.materializeFullText()).toBe("A mine more");
    expect(editor.hasUnsaved("a.txt")).toBe(true);
  } finally {
    editor.dispose();
  }
});

test("a change on disk that autosave's own write runs into becomes a conflict, not an overwrite", async () => {
  const { ws, clock, editor } = setUp({ "a.txt": "A" });
  try {
    await loadDocumentDraft(editor.documents, "a.txt");
    type(editor, "a.txt", " mine");
    ws.setDisk("a.txt", "A from another tab");
    clock.advance(1000);
    await settle();
    expect(ws.disk.get("a.txt")?.text).toBe("A from another tab");
    expect(getDocumentDraft(editor.documents, "a.txt")?.conflict?.diskText).toBe("A from another tab");
    type(editor, "a.txt", "!");
    clock.advance(1000);
    await settle();
    expect(ws.writes).toEqual([]);
    expect(ws.disk.get("a.txt")?.text).toBe("A from another tab");
  } finally {
    editor.dispose();
  }
});

test("a file deleted under unsaved edits is not written again by autosave", async () => {
  const { ws, editor } = setUp({ "a.txt": "A" });
  try {
    await loadDocumentDraft(editor.documents, "a.txt");
    type(editor, "a.txt", " kept");
    ws.deleteDisk("a.txt");
    await editor.syncFromDisk();
    expect(getDocumentDraft(editor.documents, "a.txt")?.missing).toBe(true);
    await editor.flushAutosave();
    expect(ws.disk.has("a.txt")).toBe(false);
    expect(getDocumentDraft(editor.documents, "a.txt")?.buffer.materializeFullText()).toBe("A kept");
  } finally {
    editor.dispose();
  }
});

test("a draft moved aside is not given a file by autosave", async () => {
  const { ws, editor } = setUp({ "a.txt": "A", "b.txt": "B" });
  try {
    editor.open("a.txt");
    editor.open("b.txt");
    await loadDocumentDraft(editor.documents, "a.txt");
    await loadDocumentDraft(editor.documents, "b.txt");
    type(editor, "b.txt", " draft");
    await editor.moveWithLock("a.txt", "b.txt", async () => {
      ws.setDisk("b.txt", "A");
      ws.deleteDisk("a.txt");
    });
    const detachedTab = editor.tabs.getSnapshot().find((tab) => isDetachedDocumentId(tab.path));
    expect(detachedTab).toBeDefined();
    await editor.flushAutosave();
    expect(ws.writes).toEqual([]);
    expect(detachedTab && editor.hasUnsaved(detachedTab.path)).toBe(true);
  } finally {
    editor.dispose();
  }
});

test("with autosave off, or after another tab took the workspace, nothing is written", async () => {
  const off = setUp({ "a.txt": "A" }, { enabled: false });
  try {
    await loadDocumentDraft(off.editor.documents, "a.txt");
    type(off.editor, "a.txt", "1");
    expect(off.clock.count()).toBe(0);
    await off.editor.flushAutosave();
    expect(off.ws.writes).toEqual([]);
  } finally {
    off.editor.dispose();
  }

  const lost = setUp({ "a.txt": "A" });
  try {
    await loadDocumentDraft(lost.editor.documents, "a.txt");
    type(lost.editor, "a.txt", "1");
    lost.ws.writable.set(false);
    lost.clock.advance(1000);
    await settle();
    expect(lost.ws.writes).toEqual([]);
    expect(lost.editor.hasUnsaved("a.txt")).toBe(true);
  } finally {
    lost.editor.dispose();
  }
});

test("turning autosave off cancels a save that was waiting", async () => {
  const { ws, clock, editor } = setUp({ "a.txt": "A" });
  try {
    await loadDocumentDraft(editor.documents, "a.txt");
    type(editor, "a.txt", "1");
    editor.setAutosave(false);
    clock.advance(1000);
    await settle();
    expect(ws.writes).toEqual([]);
  } finally {
    editor.dispose();
  }
});

test("edits made while autosave writes stay unsaved and are saved after the next pause", async () => {
  const { ws, clock, editor } = setUp({ "a.txt": "A" });
  try {
    await loadDocumentDraft(editor.documents, "a.txt");
    type(editor, "a.txt", "1");
    const gate = Promise.withResolvers<void>();
    ws.hold.gate = gate.promise;
    clock.advance(1000);
    await settle();
    type(editor, "a.txt", "2");
    ws.hold.gate = undefined;
    gate.resolve();
    await settle();
    expect(ws.disk.get("a.txt")?.text).toBe("A1");
    expect(editor.hasUnsaved("a.txt")).toBe(true);
    clock.advance(1000);
    await settle();
    expect(ws.disk.get("a.txt")?.text).toBe("A12");
    expect(editor.hasUnsaved("a.txt")).toBe(false);
  } finally {
    editor.dispose();
  }
});

test("a file deleted while its autosave waited for a move lock is not written again", async () => {
  const { ws, editor } = setUp({ "docs/a.txt": "A" });
  try {
    await loadDocumentDraft(editor.documents, "docs/a.txt");
    type(editor, "docs/a.txt", " edited");
    const lock = await lockDocumentPaths(editor.documents, ["docs"]);
    const saving = editor.flushAutosave();
    ws.deleteDisk("docs/a.txt");
    ws.emitChange({ removed: ["docs"] });
    lock.release();
    await saving;
    expect(ws.writes).toEqual([]);
    expect(ws.disk.has("docs/a.txt")).toBe(false);
    expect(getDocumentDraft(editor.documents, "docs/a.txt")?.buffer.materializeFullText()).toBe("A edited");
  } finally {
    editor.dispose();
  }
});

test("many autosave requests while one write is held open write the edit once", async () => {
  const { ws, editor } = setUp({ "a.txt": "A" });
  const stop = subscribeDocumentDraft(editor.documents, "a.txt", () => {});
  try {
    await loadDocumentDraft(editor.documents, "a.txt");
    type(editor, "a.txt", "1");
    const gate = Promise.withResolvers<void>();
    ws.hold.gate = gate.promise;
    const first = editor.flushAutosave();
    const more = Array.from({ length: 8 }, () => editor.flushAutosave());
    gate.resolve();
    await Promise.all(more.concat([first]));
    expect(ws.writes).toEqual(["a.txt"]);
    expect(ws.disk.get("a.txt")?.text).toBe("A1");

    const second = Promise.withResolvers<void>();
    ws.hold.gate = second.promise;
    type(editor, "a.txt", "2");
    const writing = editor.flushAutosave();
    await settle();
    type(editor, "a.txt", "3");
    const requests = Array.from({ length: 8 }, () => editor.flushAutosave());
    second.resolve();
    ws.hold.gate = undefined;
    await Promise.all(requests.concat([writing]));
    expect(ws.writes).toEqual(["a.txt", "a.txt", "a.txt"]);
    expect(ws.disk.get("a.txt")?.text).toBe("A123");
    expect(isDraftEntryDirty(getDocumentDraft(editor.documents, "a.txt")!)).toBe(false);
  } finally {
    stop();
    editor.dispose();
  }
});

test("a disposed editor saves nothing", async () => {
  const { ws, clock, editor } = setUp({ "a.txt": "A" });
  await loadDocumentDraft(editor.documents, "a.txt");
  type(editor, "a.txt", "1");
  editor.dispose();
  clock.advance(1000);
  await editor.flushAutosave();
  expect(ws.writes).toEqual([]);
});

test("the setting defaults to on, remembers off, and survives blocked storage", () => {
  const storage = memoryStorage();
  expect(loadAutosaveSetting(storage)).toBe(true);
  storeAutosaveSetting(storage, false);
  expect(storage.getItem(AUTOSAVE_SETTING_KEY)).toBe("off");
  expect(loadAutosaveSetting(storage)).toBe(false);
  storeAutosaveSetting(storage, true);
  expect(loadAutosaveSetting(storage)).toBe(true);

  const blocked = {
    getItem: (): string | null => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
    removeItem: () => {
      throw new Error("blocked");
    },
  };
  expect(loadAutosaveSetting(blocked)).toBe(true);
  expect(() => storeAutosaveSetting(blocked, false)).not.toThrow();
});
