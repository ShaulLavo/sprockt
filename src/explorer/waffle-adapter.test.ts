import { describe, expect, test } from "bun:test";
import { createSubscribable, type DirectoryLoadState } from "@shaulavo/workbench/core";
import type { SprocktEditor } from "../editor/adapter";
import { DestinationExistsError } from "../files/errors";
import type { DirEntry, FileChange, FileService } from "../files/service";
import { createWaffleFileSystemAdapter } from "./waffle-adapter";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeHarness(overrides?: {
  readdir?: (dir: string) => Promise<DirEntry[] | undefined>;
  exists?: (path: string) => Promise<boolean>;
  move?: (from: string, to: string) => Promise<void>;
  remove?: (path: string) => Promise<void>;
  openTabs?: readonly { readonly path: string; readonly unsaved?: boolean }[];
}) {
  const writable = createSubscribable(true);
  const revision = createSubscribable(0);
  const pathRevision = createSubscribable(0);
  const saveState = createSubscribable<"saved" | "saving" | "failed">("saved");
  const listeners = new Set<(change: FileChange) => void>();
  const tabs = new Map<string, boolean>((overrides?.openTabs ?? []).map((t) => [t.path, Boolean(t.unsaved)]));
  const closedTabs: string[] = [];
  const moveCalls: { from: string; to: string }[] = [];
  const removeCalls: string[] = [];

  const files: FileService = {
    list: async () => [],
    readdir: overrides?.readdir ?? (async () => []),
    read: async () => undefined,
    readBytes: async () => undefined,
    readVersioned: async () => undefined,
    size: async () => undefined,
    exists: overrides?.exists ?? (async () => false),
    write: async () => {},
    writeDurable: async () => ({ written: true, nextRevision: "1:1" as never, durable: true }),
    writeMany: async () => {},
    mkdir: async () => {},
    remove: async (path) => {
      removeCalls.push(path);
      if (overrides?.remove) await overrides.remove(path);
    },
    create: async () => {},
    move: async (from, to) => {
      moveCalls.push({ from, to });
      if (overrides?.move) await overrides.move(from, to);
    },
    upload: async () => ({ written: [], skipped: 0 }),
    exportZip: async () => ({ blob: new Blob(), skipped: [] }),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeEdits: () => () => {},
    revision,
    pathRevision,
    saveState,
    saved: async () => {},
    writable,
    dispose() {},
  };

  const store = {
    tabs: {
      getSnapshot: () => Array.from(tabs.keys(), (path) => ({ path })),
      subscribe: () => () => {},
    },
    hasUnsaved: (path: string) => tabs.get(path) === true,
    close: (path: string) => {
      closedTabs.push(path);
      tabs.delete(path);
    },
    open: () => {},
    moveWithLock: async (_from: string, _to: string, run: () => Promise<void>) => run(),
  } as unknown as SprocktEditor;

  const emitChange = (change: Partial<FileChange>) => {
    const full: FileChange = {
      paths: change.paths ?? [],
      reset: change.reset ?? false,
      moves: change.moves ?? [],
      removed: change.removed ?? [],
    };
    for (const listener of listeners) listener(full);
  };

  return { files, store, emitChange, closedTabs, moveCalls, removeCalls };
}

describe("createWaffleFileSystemAdapter", () => {
  test("ignores stale directory reads that resolve after a newer read, seed, or reset", async () => {
    const first = deferred<DirEntry[]>();
    const second = deferred<DirEntry[]>();
    let call = 0;
    const listed: { dir: string; names: string[] }[] = [];

    const harness = makeHarness({
      readdir: async () => {
        call += 1;
        return call === 1 ? first.promise : second.promise;
      },
    });

    const handle = createWaffleFileSystemAdapter({
      workspaceId: "ws-gen",
      files: harness.files,
      store: harness.store,
      onDirectoryListed(dir, entries) {
        listed.push({ dir, names: entries.map((e) => e.name) });
      },
    });

    const p1 = handle.refreshDirectory("src");
    const p2 = handle.refreshDirectory("src");

    second.resolve([{ name: "fresh.ts", kind: "file" }]);
    await p2;
    first.resolve([{ name: "stale.ts", kind: "file" }]);
    await p1;

    const state = handle.adapter.lazy!.getDirectoryState("src").getSnapshot() as Extract<
      DirectoryLoadState,
      { status: "loaded" }
    >;
    expect(state.status).toBe("loaded");
    expect(state.entries.map((e) => e.name)).toEqual(["fresh.ts"]);
    expect(listed).toEqual([{ dir: "src", names: ["fresh.ts"] }]);

    // Seeding invalidates an in-flight read so a late failure or result cannot overwrite seeded entries.
    const third = deferred<DirEntry[]>();
    const seedHarness = makeHarness({ readdir: async () => third.promise });
    const seedHandle = createWaffleFileSystemAdapter({
      workspaceId: "ws-seed",
      files: seedHarness.files,
      store: seedHarness.store,
    });
    const p3 = seedHandle.refreshDirectory("lib");
    seedHandle.seedDirectory("lib", [{ name: "seeded.ts", kind: "file" }]);
    third.reject(new Error("late failure"));
    await p3;

    const seededState = seedHandle.adapter.lazy!.getDirectoryState("lib").getSnapshot() as Extract<
      DirectoryLoadState,
      { status: "loaded" }
    >;
    expect(seededState.status).toBe("loaded");
    expect(seededState.entries.map((e) => e.name)).toEqual(["seeded.ts"]);

    // Reset invalidation rejects an in-flight read so stale entries cannot land after a reset.
    const fourth = deferred<DirEntry[]>();
    const resetHarness = makeHarness({ readdir: async () => fourth.promise });
    const resetHandle = createWaffleFileSystemAdapter({
      workspaceId: "ws-reset",
      files: resetHarness.files,
      store: resetHarness.store,
    });
    const p4 = resetHandle.refreshDirectory("app");
    resetHarness.emitChange({ reset: true });
    fourth.resolve([{ name: "stale-before-reset.ts", kind: "file" }]);
    await p4;
    expect(resetHandle.adapter.lazy!.getDirectoryState("app").getSnapshot().status).toBe("idle");

    handle.dispose();
    seedHandle.dispose();
    resetHandle.dispose();
  });

  test("a change during a listing lets the listing land, then the directory is listed again", async () => {
    const reads = [deferred<DirEntry[]>(), deferred<DirEntry[]>()];
    let call = 0;
    const harness = makeHarness({ readdir: async () => reads[call++]!.promise });
    const handle = createWaffleFileSystemAdapter({
      workspaceId: "ws-held",
      files: harness.files,
      store: harness.store,
    });
    const lazy = handle.adapter.lazy!;
    const invalidated: string[][] = [];
    lazy.subscribeInvalidation((event) => invalidated.push(event.directories.slice()));
    const names = () =>
      (
        lazy.getDirectoryState("pkg").getSnapshot() as Extract<DirectoryLoadState, { status: "loaded" }>
      ).entries.map((entry) => entry.name);

    const first = lazy.loadDirectory("pkg");
    // Changes keep coming while the listing runs; none of them cancels it.
    harness.emitChange({ paths: ["pkg/a.ts"] });
    harness.emitChange({ paths: ["pkg/b.ts"] });
    expect(invalidated.flat()).not.toContain("pkg");
    reads[0]!.resolve([{ name: "a.ts", kind: "file" }]);
    await first;
    expect(names()).toEqual(["a.ts"]);

    // Once it has landed, the held change invalidates the directory once, and it lists again.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(invalidated.filter((directories) => directories.includes("pkg"))).toHaveLength(1);
    const second = lazy.loadDirectory("pkg");
    reads[1]!.resolve([
      { name: "a.ts", kind: "file" },
      { name: "b.ts", kind: "file" },
    ]);
    await second;
    expect(names()).toEqual(["a.ts", "b.ts"]);

    // A removal still invalidates at once: the tree already shows what it takes away.
    const third = deferred<DirEntry[]>();
    reads.push(third);
    harness.emitChange({ paths: ["pkg/c.ts"] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const before = invalidated.length;
    const reload = lazy.loadDirectory("pkg");
    harness.emitChange({ removed: ["pkg/a.ts"] });
    expect(invalidated.length).toBe(before + 1);
    third.resolve([{ name: "b.ts", kind: "file" }]);
    await reload;
    handle.dispose();
  });

  test("a reload that starts while an older one waits out its pace is the one that lands", async () => {
    const listing = 20;
    const reads: string[][] = [];
    let entries = ["first.txt"];
    const harness = makeHarness({
      readdir: async () => {
        const names = entries.slice();
        reads.push(names);
        await new Promise((resolve) => setTimeout(resolve, listing));
        return names.map((name) => ({ name, kind: "file" as const }));
      },
    });
    const wakes: (() => void)[] = [];
    const handle = createWaffleFileSystemAdapter({
      workspaceId: "ws-supersede-wait",
      files: harness.files,
      store: harness.store,
      sleep: () => new Promise<void>((resolve) => wakes.push(resolve)),
    });
    const lazy = handle.adapter.lazy!;
    await lazy.loadDirectory("dir");

    // Right after a listing: this reload waits out its pace.
    const older = lazy.loadDirectory("dir", { force: true });
    expect(wakes).toHaveLength(1);
    // Once the pace has passed, a newer reload lists at once.
    await new Promise((resolve) => setTimeout(resolve, listing * 5));
    entries = ["first.txt", "second.txt"];
    const newer = lazy.loadDirectory("dir", { force: true });
    expect(wakes).toHaveLength(1);
    // The older one wakes after the newer one started: it gives way instead of listing.
    wakes[0]!();
    await Promise.all([older, newer]);
    expect(reads).toHaveLength(2);
    const state = lazy.getDirectoryState("dir").getSnapshot() as Extract<
      DirectoryLoadState,
      { status: "loaded" }
    >;
    expect(state.entries.map((entry) => entry.name)).toEqual(["first.txt", "second.txt"]);
    handle.dispose();
  });

  test("keeps clean tabs open when FileService.remove rejects, and closes only clean tabs after success", async () => {
    const failingHarness = makeHarness({
      openTabs: [
        { path: "clean.ts", unsaved: false },
        { path: "dirty.ts", unsaved: true },
      ],
      remove: async (path) => {
        if (path === "clean.ts") throw new Error("remove failed");
      },
    });
    const failingHandle = createWaffleFileSystemAdapter({
      workspaceId: "ws-rm-fail",
      files: failingHarness.files,
      store: failingHarness.store,
    });

    await expect(failingHandle.removePaths(["clean.ts"])).rejects.toThrow("remove failed");
    expect(failingHarness.closedTabs).toEqual([]);
    failingHandle.dispose();

    const okHarness = makeHarness({
      openTabs: [
        { path: "dir/clean.ts", unsaved: false },
        { path: "dir/dirty.ts", unsaved: true },
      ],
    });
    const okHandle = createWaffleFileSystemAdapter({
      workspaceId: "ws-rm-ok",
      files: okHarness.files,
      store: okHarness.store,
    });

    await okHandle.removePaths(["dir"]);
    expect(okHarness.closedTabs).toEqual(["dir/clean.ts"]);
    okHandle.dispose();
  });

  test("movePaths preflights existing destinations (including non-readdir entries like sockets) and duplicate names before moving the first item", async () => {
    const harness = makeHarness({
      // readdir intentionally omits Unix sockets while exists() uses the same lookup as FileService.move.
      readdir: async () => [],
      exists: async (path) => path === "dest/b.txt",
    });
    const handle = createWaffleFileSystemAdapter({
      workspaceId: "ws-move",
      files: harness.files,
      store: harness.store,
    });

    await expect(
      handle.movePaths([
        { from: "a.txt", to: "dest/a.txt" },
        { from: "b.txt", to: "dest/b.txt" },
      ]),
    ).rejects.toBeInstanceOf(DestinationExistsError);
    expect(harness.moveCalls).toEqual([]);

    await expect(
      handle.movePaths([
        { from: "one/same.txt", to: "dest/same.txt" },
        { from: "two/same.txt", to: "dest/same.txt" },
      ]),
    ).rejects.toBeInstanceOf(DestinationExistsError);
    expect(harness.moveCalls).toEqual([]);

    handle.dispose();
  });

  test("re-reads an invalidated loaded directory even when loadDirectory is called without force", async () => {
    let entries: DirEntry[] = [{ name: "initial.txt", kind: "file" }];
    const harness = makeHarness({ readdir: async () => entries });
    const handle = createWaffleFileSystemAdapter({
      workspaceId: "ws-stale",
      files: harness.files,
      store: harness.store,
    });

    await handle.adapter.lazy!.loadDirectory("");
    expect(
      (
        handle.adapter.lazy!.getDirectoryState("").getSnapshot() as Extract<
          DirectoryLoadState,
          { status: "loaded" }
        >
      ).entries.map((e) => e.name),
    ).toEqual(["initial.txt"]);

    entries = [
      { name: "initial.txt", kind: "file" },
      { name: "added.txt", kind: "file" },
    ];
    harness.emitChange({ paths: ["added.txt"] });
    await handle.adapter.lazy!.loadDirectory("");

    expect(
      (
        handle.adapter.lazy!.getDirectoryState("").getSnapshot() as Extract<
          DirectoryLoadState,
          { status: "loaded" }
        >
      ).entries.map((e) => e.name),
    ).toEqual(["initial.txt", "added.txt"]);
    handle.dispose();
  });

  test("waits for a superseding forced reload to publish when the older read finishes first", async () => {
    const initial = [{ name: "a.txt", kind: "file" as const }];
    const firstReload = deferred<DirEntry[]>();
    const secondReload = deferred<DirEntry[]>();
    let call = 0;

    const harness = makeHarness({
      readdir: async () => {
        call += 1;
        if (call === 1) return initial;
        return call === 2 ? firstReload.promise : secondReload.promise;
      },
    });
    const handle = createWaffleFileSystemAdapter({
      workspaceId: "ws-supersede",
      files: harness.files,
      store: harness.store,
    });

    await handle.adapter.lazy!.loadDirectory("");
    const before = handle.adapter.lazy!.getDirectoryState("").getSnapshot();
    let publications = 0;
    const unsub = handle.adapter.lazy!.getDirectoryState("").subscribe(() => {
      publications += 1;
    });

    const p1 = handle.adapter.lazy!.loadDirectory("", { force: true });
    const p2 = handle.adapter.lazy!.loadDirectory("", { force: true });
    let p1Settled = false;
    const p1Done = (async () => {
      await p1;
      p1Settled = true;
    })();

    // Older read resolves first while the superseding read is still in flight.
    firstReload.resolve([{ name: "stale.txt", kind: "file" }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(p1Settled).toBe(false);
    expect(publications).toBe(0);

    secondReload.resolve([
      { name: "a.txt", kind: "file" },
      { name: "taken.txt", kind: "file" },
    ]);
    await Promise.all([p1Done, p2]);

    expect(p1Settled).toBe(true);
    expect(publications).toBe(1);
    const after = handle.adapter.lazy!.getDirectoryState("").getSnapshot() as Extract<
      DirectoryLoadState,
      { status: "loaded" }
    >;
    expect(after).not.toBe(before);
    expect(after.entries.map((e) => e.name)).toEqual(["a.txt", "taken.txt"]);

    unsub();
    handle.dispose();
  });

  test("a non-forced caller joining an in-flight reload waits for a superseding forced reload", async () => {
    const firstReload = Promise.withResolvers<DirEntry[]>();
    const secondReload = Promise.withResolvers<DirEntry[]>();
    let reads = 0;
    const harness = makeHarness({
      readdir: async () => {
        reads += 1;
        if (reads === 1) return [{ name: "initial.txt", kind: "file" }];
        if (reads === 2) return firstReload.promise;
        return secondReload.promise;
      },
    });
    const handle = createWaffleFileSystemAdapter({
      workspaceId: "ws-join-supersede",
      files: harness.files,
      store: harness.store,
    });

    await handle.adapter.lazy!.loadDirectory("");
    const first = handle.adapter.lazy!.loadDirectory("", { force: true });
    // Non-forced caller joins the in-flight reload.
    const joined = handle.adapter.lazy!.loadDirectory("");
    // Third caller supersedes the in-flight reload with a forced reload.
    const forced = handle.adapter.lazy!.loadDirectory("", { force: true });

    let joinedSettled = false;
    const joinedDone = (async () => {
      await joined;
      joinedSettled = true;
    })();

    firstReload.resolve([{ name: "stale.txt", kind: "file" }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(joinedSettled).toBe(false);

    secondReload.resolve([{ name: "fresh.txt", kind: "file" }]);
    await Promise.all([first, joinedDone, forced]);

    expect(joinedSettled).toBe(true);
    const snap = handle.adapter.lazy!.getDirectoryState("").getSnapshot() as Extract<
      DirectoryLoadState,
      { status: "loaded" }
    >;
    expect(snap.entries.map((entry) => entry.name)).toEqual(["fresh.txt"]);
    handle.dispose();
  });

  test("a directory that keeps changing is listed again only after a pause as long as three listings", async () => {
    const listing = 20;
    const listedAt: number[] = [];
    const waits: number[] = [];
    let entries: DirEntry[] = [];
    const harness = makeHarness({
      readdir: async () => {
        listedAt.push(performance.now());
        await new Promise((resolve) => setTimeout(resolve, listing));
        return entries;
      },
    });
    const handle = createWaffleFileSystemAdapter({
      workspaceId: "ws-paced",
      files: harness.files,
      store: harness.store,
      sleep: async (ms) => {
        waits.push(ms);
        await new Promise((resolve) => setTimeout(resolve, ms));
      },
    });
    const lazy = handle.adapter.lazy!;
    const names = () =>
      (
        lazy.getDirectoryState("many").getSnapshot() as Extract<DirectoryLoadState, { status: "loaded" }>
      ).entries.map((entry) => entry.name);

    // The first listing starts at once.
    await lazy.loadDirectory("many");
    expect(waits).toEqual([]);

    // A change right after it: the next listing waits, then shows the change.
    entries = [{ name: "0.txt", kind: "file" }];
    harness.emitChange({ paths: ["many/0.txt"] });
    await lazy.loadDirectory("many", { force: true });
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(listing);
    expect(listedAt[1]! - listedAt[0]!).toBeGreaterThanOrEqual(listing * 3);
    expect(names()).toEqual(["0.txt"]);

    // A change made while a listing waits is in the listing that follows the wait.
    entries = [{ name: "0.txt", kind: "file" }];
    harness.emitChange({ paths: ["many/1.txt"] });
    const reload = lazy.loadDirectory("many", { force: true });
    entries = [
      { name: "0.txt", kind: "file" },
      { name: "1.txt", kind: "file" },
    ];
    harness.emitChange({ paths: ["many/1.txt"] });
    await reload;
    expect(names()).toEqual(["0.txt", "1.txt"]);
    handle.dispose();
  });
});
