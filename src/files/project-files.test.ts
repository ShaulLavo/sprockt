import { expect, test } from "bun:test";
import { DurableWriteError, type RootedFilesystem } from "@waffle-os/runtime";
import { ProjectPathError } from "../workspace/paths";
import { FolderGoneError } from "./errors";
import { createProjectFiles, type ProjectFiles, type ProjectFilesystem } from "./project-files";
import type { DurableWriteResult } from "./service";
import { createWaffleTestFilesystem, type WaffleTestSetup } from "./waffle-test-fs";

const noWatch = () => () => {};
const later = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

function wrapRooted(
  filesystem: ProjectFilesystem,
  decorate: (rooted: RootedFilesystem) => RootedFilesystem,
): ProjectFilesystem {
  return {
    ...filesystem,
    async bindRoot(rootPath) {
      return decorate(await filesystem.bindRoot(rootPath));
    },
  };
}

function slowed(filesystem: ProjectFilesystem, writeMs = 0): ProjectFilesystem {
  return wrapRooted(filesystem, (rooted) => ({
    ...rooted,
    stat: async (path, options) => (await later(), rooted.stat(path, options)),
    readFile: async (path, options) => (await later(), rooted.readFile(path, options)),
    move: async (from, to, options) => (await later(), rooted.move(from, to, options)),
    mkdirp: async (path, options) => (await later(writeMs), rooted.mkdirp(path, options)),
    writeFile: async (path, data, options) => (await later(writeMs), rooted.writeFile(path, data, options)),
  }));
}

function createSetup(setup: WaffleTestSetup = {}) {
  const waffle = createWaffleTestFilesystem({ manualFlush: true, ...setup });
  const service = createProjectFiles(waffle.filesystem, noWatch);
  return {
    ...waffle,
    service,
    cleanup() {
      service.dispose();
      waffle.dispose();
    },
  };
}

test("paths that are absolute or climb out of the project are refused and nothing is written", async () => {
  const ctx = createSetup();
  try {
    const bad = ["../outside.txt", "/etc/passwd", "a/../../b", "a//b", "./a", "", "a\0b"];
    const attempts = bad.flatMap((path) => [
      ctx.service.write(path, "x"),
      ctx.service.read(path),
      ctx.service.remove(path),
    ]);
    const outcomes = await Promise.allSettled(attempts.concat([ctx.service.move("ok.txt", "../moved.txt")]));
    expect(outcomes).toHaveLength(22);
    for (const outcome of outcomes) {
      expect(outcome.status).toBe("rejected");
      expect(outcome.status === "rejected" && outcome.reason).toBeInstanceOf(ProjectPathError);
    }
    expect(ctx.fileCount()).toBe(0);
  } finally {
    ctx.cleanup();
  }
});

test("files are written into directories that do not exist yet", async () => {
  const ctx = createSetup();
  try {
    await ctx.service.write("src/deep/er/main.ts", "nested");
    await ctx.service.writeMany({ "pkg/a/one.ts": "1", "pkg/b/two.ts": "2", "top.ts": "3" });
    await ctx.service.mkdir("empty/inside");
    expect(ctx.text("/workspace/src/deep/er/main.ts")).toBe("nested");
    expect(ctx.text("/workspace/pkg/b/two.ts")).toBe("2");
    expect(await ctx.service.read("not/there/at/all.ts")).toBeUndefined();
  } finally {
    ctx.cleanup();
  }
});

test("a bulk write with one bad path writes none of its files", async () => {
  const ctx = createSetup();
  try {
    const write = ctx.service.writeMany({ "src/ok.ts": "ok", "../../etc/evil": "evil" });
    await expect(write).rejects.toBeInstanceOf(ProjectPathError);
    expect(ctx.fileCount()).toBe(0);
  } finally {
    ctx.cleanup();
  }
});

test("a link that leaves the project is not written or read through", async () => {
  const ctx = createSetup({
    links: { "/workspace/out": "/home/guest", "/workspace/up": "../etc" },
    directories: ["/home", "/home/guest", "/etc"],
    files: { "/home/guest/notes.txt": "private", "/etc/passwd": "root" },
  });
  try {
    await expect(ctx.service.write("out/secret.txt", "x")).rejects.toBeInstanceOf(ProjectPathError);
    await expect(ctx.service.write("out/notes.txt", "x")).rejects.toBeInstanceOf(ProjectPathError);
    await expect(ctx.service.read("out/notes.txt")).rejects.toBeInstanceOf(ProjectPathError);
    await expect(ctx.service.read("up/passwd")).rejects.toBeInstanceOf(ProjectPathError);
    await expect(ctx.service.writeMany({ "a.txt": "a", "out/b.txt": "b" })).rejects.toBeInstanceOf(
      ProjectPathError,
    );
    expect(ctx.allFiles()).toEqual(["/etc/passwd", "/home/guest/notes.txt"]);
    expect(ctx.text("/home/guest/notes.txt")).toBe("private");
  } finally {
    ctx.cleanup();
  }
});

test("a link whose target only looks inside the project when read as text is refused", async () => {
  const ctx = createSetup({
    links: { "/workspace/l1": "/home/guest/x", "/workspace/l2": "l1/.." },
    directories: ["/home", "/home/guest", "/home/guest/x"],
    files: { "/home/guest/existing.txt": "private" },
  });
  try {
    await expect(ctx.service.write("l2/escaped.txt", "x")).rejects.toBeInstanceOf(ProjectPathError);
    await expect(ctx.service.write("l2/existing.txt", "x")).rejects.toBeInstanceOf(ProjectPathError);
    await expect(ctx.service.read("l2/existing.txt")).rejects.toBeInstanceOf(ProjectPathError);
    await expect(ctx.service.move("l2/existing.txt", "stolen.txt")).rejects.toBeInstanceOf(ProjectPathError);
    expect(ctx.allFiles()).toEqual(["/home/guest/existing.txt"]);
    expect(ctx.text("/home/guest/existing.txt")).toBe("private");
  } finally {
    ctx.cleanup();
  }
});

test("a directory link that stays inside the project is followed for files that exist", async () => {
  const ctx = createSetup({
    links: { "/workspace/alias": "src" },
    directories: ["/workspace/src"],
    files: { "/workspace/src/main.ts": "old" },
  });
  try {
    expect(await ctx.service.read("alias/main.ts")).toBe("old");
    await ctx.service.write("alias/main.ts", "new");
    expect(ctx.text("/workspace/src/main.ts")).toBe("new");
  } finally {
    ctx.cleanup();
  }
});

test("a link is never the entry read or written, and direct or nested creation under a directory link is refused", async () => {
  const ctx = createSetup({
    links: { "/workspace/link.txt": "real.txt", "/workspace/alias": "src" },
    directories: ["/workspace/src"],
    files: { "/workspace/real.txt": "real", "/workspace/old.ts": "old" },
  });
  try {
    await expect(ctx.service.read("link.txt")).rejects.toBeInstanceOf(ProjectPathError);
    await expect(ctx.service.write("link.txt", "x")).rejects.toBeInstanceOf(ProjectPathError);
    await expect(ctx.service.write("alias/new.ts", "x")).rejects.toBeInstanceOf(ProjectPathError);
    await expect(ctx.service.write("alias/newdir/file.ts", "x")).rejects.toBeInstanceOf(ProjectPathError);
    await expect(ctx.service.mkdir("alias/deeper")).rejects.toBeInstanceOf(ProjectPathError);
    await expect(ctx.service.mkdir("alias/a/b")).rejects.toBeInstanceOf(ProjectPathError);
    await expect(ctx.service.move("old.ts", "alias/new.ts")).rejects.toBeInstanceOf(ProjectPathError);
    await expect(ctx.service.move("old.ts", "alias/newdir/new.ts")).rejects.toBeInstanceOf(ProjectPathError);
    expect(ctx.text("/workspace/real.txt")).toBe("real");
    expect(ctx.text("/workspace/old.ts")).toBe("old");
  } finally {
    ctx.cleanup();
  }
});

test("whole-batch preflight rejects writeMany and upload with zero writes when a later entry creates under a symlink", async () => {
  const ctx = createSetup({
    links: { "/workspace/alias": "src" },
    directories: ["/workspace/src"],
  });
  try {
    await expect(
      ctx.service.writeMany({
        "ok-first.ts": "should not write",
        "alias/new.ts": "disallowed",
      }),
    ).rejects.toBeInstanceOf(ProjectPathError);
    expect(ctx.hasFile("/workspace/ok-first.ts")).toBe(false);

    await expect(
      ctx.service.upload(
        [
          { path: "ok-upload.ts", data: new Blob(["should not write"]) },
          { path: "alias/newdir/file.ts", data: new Blob(["disallowed"]) },
        ],
        "",
      ),
    ).rejects.toBeInstanceOf(ProjectPathError);
    expect(ctx.hasFile("/workspace/ok-upload.ts")).toBe(false);
    expect(ctx.fileCount()).toBe(0);
  } finally {
    ctx.cleanup();
  }
});

test("uploading through an absolute intra-workspace symlink into an existing real subdir succeeds", async () => {
  const ctx = createSetup({
    links: { "/workspace/container/alias": "/workspace/sibling" },
    directories: ["/workspace/container", "/workspace/sibling", "/workspace/sibling/deep"],
    files: { "/workspace/container/ordinary.txt": "ordinary" },
  });
  try {
    const result = await ctx.service.upload(
      [
        { path: "ordinary.txt", data: new Blob(["new ordinary"]) },
        { path: "alias/deep/notes.txt", data: new Blob(["from upload"]) },
      ],
      "container",
    );
    expect(result.skipped).toBe(0);
    expect(ctx.text("/workspace/container/ordinary.txt")).toBe("new ordinary");
    expect(ctx.text("/workspace/sibling/deep/notes.txt")).toBe("from upload");
  } finally {
    ctx.cleanup();
  }
});

test("a link itself can be removed, wherever it points", async () => {
  const ctx = createSetup({
    links: { "/workspace/out": "/home/guest" },
    directories: ["/home/guest"],
  });
  try {
    await expect(ctx.service.remove("out")).resolves.toBeUndefined();
    expect(await ctx.service.exists("out")).toBe(false);
  } finally {
    ctx.cleanup();
  }
});

test("a loop of links fails instead of being followed forever", async () => {
  const ctx = createSetup({ links: { "/workspace/a": "b", "/workspace/b": "a" } });
  try {
    await expect(ctx.service.read("a/file")).rejects.toThrow();
    await expect(ctx.service.write("a/file", "x")).rejects.toThrow();
    expect(ctx.fileCount()).toBe(0);
  } finally {
    ctx.cleanup();
  }
});

test("the state is `saving` from the start of a write until its flush finished", async () => {
  const ctx = createSetup();
  try {
    expect(ctx.service.saveState.getSnapshot()).toBe("saved");

    const writing = ctx.service.write("a.txt", "one");
    expect(ctx.service.saveState.getSnapshot()).toBe("saving");
    await writing;
    expect(ctx.service.saveState.getSnapshot()).toBe("saving");
    expect(ctx.flushes).toHaveLength(1);

    await ctx.finishFlushes();
    expect(ctx.service.saveState.getSnapshot()).toBe("saved");
    await expect(ctx.service.saved()).resolves.toBeUndefined();
  } finally {
    ctx.cleanup();
  }
});

test("a change outside the project (node_modules, a guest's home) still has to be flushed", async () => {
  const waffle = createWaffleTestFilesystem({ manualFlush: true });
  const watchers: ((names: readonly (string | null)[]) => void)[] = [];
  const service = createProjectFiles(waffle.filesystem, ({ onUpdate }) => {
    watchers.push((names) =>
      onUpdate(names.map((name, index) => ({ type: "change" as const, id: BigInt(index), name }))),
    );
    return () => {};
  });
  try {
    const before = service.revision.getSnapshot();
    watchers[0]?.(["workspace/node_modules/react/index.js"]);
    expect(service.saveState.getSnapshot()).toBe("saving");
    await waffle.finishFlushes();
    expect(service.saveState.getSnapshot()).toBe("saved");
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(service.revision.getSnapshot()).toBe(before);
  } finally {
    service.dispose();
    waffle.dispose();
  }
});

test("a write is skipped when the file changed since it was read", async () => {
  const ctx = createSetup();
  try {
    await ctx.service.write("a.txt", "what I read");
    const stale = await ctx.service.readVersioned("a.txt");
    await ctx.service.write("a.txt", "from the shell");
    const current = await ctx.service.readVersioned("a.txt");

    expect(await ctx.service.writeDurable("a.txt", "mine", stale!.version)).toEqual({
      written: false,
      currentText: "from the shell",
      currentRevision: current!.version,
    });
    expect(ctx.text("/workspace/a.txt")).toBe("from the shell");

    const updated = await ctx.service.writeDurable("a.txt", "mine", current!.version);
    expect(updated.written).toBe(true);
    expect(ctx.text("/workspace/a.txt")).toBe("mine");
    const created = await ctx.service.writeDurable("new.txt", "fresh", undefined);
    expect(created.written).toBe(true);
  } finally {
    ctx.cleanup();
  }
});

test("a write expecting no file never replaces one that appeared after the check", async () => {
  const waffle = createWaffleTestFilesystem();
  let raced = false;
  const racingFs = wrapRooted(waffle.filesystem, (rooted) => ({
    ...rooted,
    async writeFileDurable(path, content, options) {
      if (path === "new.txt" && !raced) {
        raced = true;
        waffle.writeRaw("/workspace/new.txt", "from the shell");
      }
      return rooted.writeFileDurable(path, content, options);
    },
  }));
  const service = createProjectFiles(racingFs, noWatch);
  try {
    const outcome = await service.writeDurable("new.txt", "mine", undefined);
    expect(outcome.written).toBe(false);
    if (!outcome.written) expect(outcome.currentText).toBe("from the shell");
    expect(waffle.text("/workspace/new.txt")).toBe("from the shell");
  } finally {
    service.dispose();
    waffle.dispose();
  }
});

test("after the workspace moved to another tab every write is refused", async () => {
  const ctx = createSetup();
  try {
    ctx.service.revoke(new Error("This workspace is open in another tab"));

    expect(ctx.service.writable.getSnapshot()).toBe(false);
    expect(ctx.service.saveState.getSnapshot()).toBe("failed");
    await expect(ctx.service.write("a.txt", "late")).rejects.toThrow("another tab");
    await expect(ctx.service.saved()).rejects.toThrow("another tab");
    expect(ctx.fileCount()).toBe(0);
  } finally {
    ctx.cleanup();
  }
});

test("of two overlapping conditional saves from two tabs, the second sees the first", async () => {
  const waffle = createWaffleTestFilesystem({ files: { "/workspace/shared.txt": "base\n" } });
  const first = createProjectFiles(slowed(waffle.filesystem), noWatch);
  const second = createProjectFiles(slowed(waffle.filesystem), noWatch);
  try {
    const initial = await first.readVersioned("shared.txt");
    const outcomes = await Promise.all([
      first.writeDurable("shared.txt", "base\nfirst tab", initial!.version),
      second.writeDurable("shared.txt", "base\nsecond tab", initial!.version),
    ]);

    expect(outcomes.filter((outcome) => outcome.written)).toHaveLength(1);
    const refused = outcomes.find((outcome) => !outcome.written);
    expect(refused?.written).toBe(false);
    if (refused && !refused.written) {
      expect(refused.currentText).toBe(waffle.text("/workspace/shared.txt"));
    }
  } finally {
    first.dispose();
    second.dispose();
    waffle.dispose();
  }
});

test("of two overlapping moves to one free name, the second fails and keeps its source", async () => {
  const waffle = createWaffleTestFilesystem({
    files: { "/workspace/a.txt": "first payload", "/workspace/b.txt": "second payload" },
  });
  const first = createProjectFiles(slowed(waffle.filesystem), noWatch);
  const second = createProjectFiles(slowed(waffle.filesystem), noWatch);
  try {
    const moves = await Promise.allSettled([first.move("a.txt", "out.txt"), second.move("b.txt", "out.txt")]);

    expect(moves.map((move) => move.status).toSorted()).toEqual(["fulfilled", "rejected"]);
    const lost = moves[0].status === "rejected" ? "/workspace/a.txt" : "/workspace/b.txt";
    expect(waffle.hasFile(lost)).toBe(true);
    expect([waffle.text("/workspace/out.txt")]).not.toContain(waffle.text(lost));
  } finally {
    first.dispose();
    second.dispose();
    waffle.dispose();
  }
});

async function runSaveRace(
  secondAction: (second: ProjectFiles) => Promise<unknown>,
  verify: (waffle: ReturnType<typeof createWaffleTestFilesystem>, save: DurableWriteResult) => void,
): Promise<void> {
  const waffle = createWaffleTestFilesystem({
    directories: ["/workspace/src"],
    files: { "/workspace/src/file.txt": "old" },
  });
  const first = createProjectFiles(slowed(waffle.filesystem, 25), noWatch);
  const second = createProjectFiles(slowed(waffle.filesystem), noWatch);
  try {
    const initial = await first.readVersioned("src/file.txt");
    const [save] = await Promise.all([
      first.writeDurable("src/file.txt", "new", initial!.version),
      secondAction(second),
    ]);
    verify(waffle, save);
  } finally {
    first.dispose();
    second.dispose();
    waffle.dispose();
  }
}

test("a save racing another tab's delete of its folder never brings the folder back", async () => {
  await runSaveRace(
    (second) => second.remove("src"),
    (waffle, save) => {
      expect(waffle.hasFile("/workspace/src/file.txt")).toBe(false);
      if (!save.written) expect(save.currentText).toBeUndefined();
    },
  );
});

test("a save racing another tab's move of its folder lands in the moved folder or is a conflict", async () => {
  await runSaveRace(
    (second) => second.move("src", "moved"),
    (waffle, save) => {
      expect(waffle.hasFile("/workspace/src/file.txt")).toBe(false);
      if (save.written) expect(waffle.text("/workspace/moved/file.txt")).toBe("new");
      else expect(waffle.text("/workspace/moved/file.txt")).toBe("old");
    },
  );
});

test("two saves of one file through a folder link and its target: one lands, one is a conflict", async () => {
  const waffle = createWaffleTestFilesystem({
    links: { "/workspace/alias": "/workspace/real" },
    directories: ["/workspace/real", "/workspace/real/sub"],
    files: { "/workspace/real/sub/file.txt": "base" },
  });
  const first = createProjectFiles(slowed(waffle.filesystem), noWatch);
  const second = createProjectFiles(slowed(waffle.filesystem), noWatch);
  try {
    const initial = await first.readVersioned("real/sub/file.txt");
    const outcomes = await Promise.all([
      first.writeDurable("real/sub/file.txt", "through the folder", initial!.version),
      second.writeDurable("alias/sub/file.txt", "through the link", initial!.version),
    ]);

    expect(outcomes.filter((outcome) => outcome.written)).toHaveLength(1);
  } finally {
    first.dispose();
    second.dispose();
    waffle.dispose();
  }
});

test("two moves to one free name spelled through a folder link and its target: one fails", async () => {
  const waffle = createWaffleTestFilesystem({
    links: { "/workspace/alias": "/workspace/real" },
    directories: ["/workspace/real", "/workspace/real/sub"],
    files: { "/workspace/a.txt": "first payload", "/workspace/b.txt": "second payload" },
  });
  const first = createProjectFiles(slowed(waffle.filesystem), noWatch);
  const second = createProjectFiles(slowed(waffle.filesystem), noWatch);
  try {
    const moves = await Promise.allSettled([
      first.move("a.txt", "real/sub/out.txt"),
      second.move("b.txt", "alias/sub/out.txt"),
    ]);

    expect(moves.map((move) => move.status).toSorted()).toEqual(["fulfilled", "rejected"]);
    const kept = moves[0].status === "rejected" ? "/workspace/a.txt" : "/workspace/b.txt";
    expect(waffle.hasFile(kept)).toBe(true);
  } finally {
    first.dispose();
    second.dispose();
    waffle.dispose();
  }
});

test("a write whose parent folder was deleted before commit fails with FolderGoneError without recreating it", async () => {
  const waffle = createWaffleTestFilesystem({
    directories: ["/workspace/src"],
    files: { "/workspace/src/file.txt": "old" },
  });
  const gatedFs = wrapRooted(waffle.filesystem, (rooted) => ({
    ...rooted,
    async writeFile(path, data, options) {
      waffle.removeRaw("/workspace/src");
      return rooted.writeFile(path, data, options);
    },
  }));
  const service = createProjectFiles(gatedFs, noWatch);
  try {
    await expect(service.write("src/file.txt", "new")).rejects.toBeInstanceOf(FolderGoneError);
    expect(waffle.hasFile("/workspace/src/file.txt")).toBe(false);
    expect(waffle.mem.lookup("/workspace/src", false)).toBeUndefined();
  } finally {
    service.dispose();
    waffle.dispose();
  }
});

test("directory delete-and-recreate at the same path fails requireDir nodeId check with FolderGoneError", async () => {
  const waffle = createWaffleTestFilesystem({
    directories: ["/workspace/src"],
    files: { "/workspace/src/file.txt": "old" },
  });
  const gatedFs = wrapRooted(waffle.filesystem, (rooted) => ({
    ...rooted,
    async writeFile(path, data, options) {
      // Delete and recreate `/workspace/src` at the exact same path — gets a brand new nodeId.
      waffle.removeRaw("/workspace/src");
      waffle.mkdirRaw("/workspace/src");
      return rooted.writeFile(path, data, options);
    },
  }));
  const service = createProjectFiles(gatedFs, noWatch);
  try {
    await expect(service.write("src/file.txt", "new")).rejects.toBeInstanceOf(FolderGoneError);
    expect(waffle.hasFile("/workspace/src/file.txt")).toBe(false);
  } finally {
    service.dispose();
    waffle.dispose();
  }
});

test("symlink retargeted mid-operation fails requireDir with FolderGoneError instead of redirecting writes", async () => {
  const waffle = createWaffleTestFilesystem({
    links: { "/workspace/container/alias": "/workspace/first" },
    directories: ["/workspace/container", "/workspace/first", "/workspace/second"],
    files: { "/workspace/first/notes.txt": "first", "/workspace/second/notes.txt": "second" },
  });
  const gatedFs = wrapRooted(waffle.filesystem, (rooted) => ({
    ...rooted,
    async writeFile(path, data, options) {
      if (path === "container/alias/notes.txt") {
        waffle.removeRaw("/workspace/container/alias");
        waffle.addSymlink("/workspace/container/alias", "/workspace/second");
      }
      return rooted.writeFile(path, data, options);
    },
  }));
  const service = createProjectFiles(gatedFs, noWatch);
  try {
    await expect(
      service.writeMany({
        "container/alias/notes.txt": "updated",
      }),
    ).rejects.toBeInstanceOf(FolderGoneError);
    expect(waffle.text("/workspace/first/notes.txt")).toBe("first");
    expect(waffle.text("/workspace/second/notes.txt")).toBe("second");
  } finally {
    service.dispose();
    waffle.dispose();
  }
});

test("nested upload whose deeper parent (container/deep) is deleted before commit fails with FolderGoneError without resurrecting it", async () => {
  const waffle = createWaffleTestFilesystem({
    directories: ["/workspace/container", "/workspace/container/deep"],
  });
  const gatedFs = wrapRooted(waffle.filesystem, (rooted) => ({
    ...rooted,
    async writeFile(path, data, options) {
      if (path === "container/deep/file.txt") {
        waffle.removeRaw("/workspace/container/deep");
      }
      return rooted.writeFile(path, data, options);
    },
  }));
  const service = createProjectFiles(gatedFs, noWatch);
  try {
    await expect(
      service.upload([{ path: "deep/file.txt", data: new Blob(["payload"]) }], "container"),
    ).rejects.toBeInstanceOf(FolderGoneError);
    expect(waffle.mem.lookup("/workspace/container/deep", false)).toBeUndefined();
  } finally {
    service.dispose();
    waffle.dispose();
  }
});

test("a failed upload stops new work and publishes partial writes", async () => {
  const ctx = createSetup({ directories: ["/workspace/docs"] });
  try {
    const edits: (readonly string[])[] = [];
    ctx.service.subscribeEdits((paths) => edits.push(paths));
    const changes: string[][] = [];
    ctx.service.subscribe((change) => changes.push(Array.from(change.paths)));

    const badRead = Promise.withResolvers<ArrayBuffer>();
    const slowRead = Promise.withResolvers<ArrayBuffer>();
    const badBlob = { arrayBuffer: () => badRead.promise } as unknown as Blob;
    const slowBlob = { arrayBuffer: () => slowRead.promise } as unknown as Blob;

    const upload = ctx.service
      .upload(
        [
          { path: "done.txt", data: new Blob(["already written"]) },
          { path: "bad.txt", data: badBlob },
          { path: "slow.txt", data: slowBlob },
        ],
        "docs",
      )
      .catch((error: unknown) => error);

    await later(15);
    expect(ctx.text("/workspace/docs/done.txt")).toBe("already written");
    badRead.reject(new Error("source file disappeared"));
    await later(15);
    slowRead.resolve(new TextEncoder().encode("late sibling").buffer);

    const error = await upload;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("source file disappeared");
    expect(ctx.hasFile("/workspace/docs/slow.txt")).toBe(false);
    expect(ctx.service.saveState.getSnapshot()).toBe("saving");
    expect(edits).toEqual([["docs/done.txt"]]);
    await later(70);
    expect(changes.flat()).toContain("docs/done.txt");
    await ctx.finishFlushes();
    expect(ctx.service.saveState.getSnapshot()).toBe("saved");
  } finally {
    ctx.cleanup();
  }
});

function symlinkChainSetup(length: number): WaffleTestSetup {
  const links: Record<string, string> = {};
  for (let index = 1; index < length; index += 1) {
    links[`/workspace/chain/l${index}`] = `/workspace/chain/l${index + 1}`;
  }
  links[`/workspace/chain/l${length}`] = "/workspace/target";
  return {
    links,
    directories: ["/workspace/chain", "/workspace/target"],
    files: { "/workspace/target/notes.txt": "before" },
  };
}

test("a bulk write succeeds on a 40-hop symlink chain and fails closed on a 41-hop chain", async () => {
  const forty = createSetup(symlinkChainSetup(40));
  try {
    await forty.service.writeMany({ "chain/l1/notes.txt": "forty" });
    expect(forty.text("/workspace/target/notes.txt")).toBe("forty");
  } finally {
    forty.cleanup();
  }

  const fortyOne = createSetup(symlinkChainSetup(41));
  try {
    await expect(fortyOne.service.writeMany({ "chain/l1/notes.txt": "too deep" })).rejects.toThrow();
    expect(fortyOne.text("/workspace/target/notes.txt")).toBe("before");
  } finally {
    fortyOne.cleanup();
  }
});

test("exists detects occupied paths including Unix sockets omitted by readdir", async () => {
  const ctx = createSetup({
    directories: ["/workspace/dest"],
    files: { "/workspace/dest/file.txt": "ok" },
  });
  try {
    ctx.addSocket("/workspace/dest/sock.txt");
    expect((await ctx.service.readdir("dest"))?.map((e) => e.name)).toEqual(["file.txt"]);
    expect(await ctx.service.exists("dest/file.txt")).toBe(true);
    expect(await ctx.service.exists("dest/sock.txt")).toBe(true);
    expect(await ctx.service.exists("dest/missing.txt")).toBe(false);
  } finally {
    ctx.cleanup();
  }
});

test("writeDurable returns durable receipt, surfaces appliedVersion on checkpoint failure, and rejects on OWNER_LOST", async () => {
  let mode: "ok" | "checkpoint-fail" | "owner-lost" = "ok";
  const waffle = createWaffleTestFilesystem({
    files: { "/workspace/a.txt": "v1" },
    beforeDurableWrite() {
      if (mode === "owner-lost") return new DurableWriteError("OWNER_LOST");
      return undefined;
    },
    onDurableWrite(_path, appliedVersion) {
      if (mode === "checkpoint-fail") {
        return new DurableWriteError("CHECKPOINT_FAILED", appliedVersion, 29);
      }
      return undefined;
    },
  });
  const service = createProjectFiles(waffle.filesystem, noWatch);
  try {
    const initial = await service.readVersioned("a.txt");
    expect(initial?.text).toBe("v1");

    // 1. Normal durable save advances revision.
    const first = await service.writeDurable("a.txt", "v2", initial!.version);
    expect(first.written).toBe(true);
    if (!first.written) return;
    expect(first.durable).toBe(true);
    expect(service.saveState.getSnapshot()).toBe("saved");

    // 2. Stale expectedVersion returns conflict with latest text & revision.
    const conflict = await service.writeDurable("a.txt", "stale", initial!.version);
    expect(conflict).toEqual({
      written: false,
      currentText: "v2",
      currentRevision: first.nextRevision,
    });

    // 3. Checkpoint failure after live apply returns durable: false with appliedVersion and marks saveState failed.
    mode = "checkpoint-fail";
    const undurable = await service.writeDurable("a.txt", "v3", first.nextRevision);
    expect(undurable.written).toBe(true);
    if (!undurable.written) return;
    expect(undurable.durable).toBe(false);
    expect(waffle.text("/workspace/a.txt")).toBe("v3");
    expect(service.saveState.getSnapshot()).toBe("failed");

    // 4. Retry CAS against undurable.nextRevision succeeds once storage recovers.
    mode = "ok";
    const recovered = await service.writeDurable("a.txt", "v3", undurable.nextRevision);
    expect(recovered.written).toBe(true);
    if (!recovered.written) return;
    expect(recovered.durable).toBe(true);
    expect(service.saveState.getSnapshot()).toBe("saved");

    // 5. OWNER_LOST rejects (outcome unknown, appliedVersion undefined).
    mode = "owner-lost";
    await expect(service.writeDurable("a.txt", "v4", recovered.nextRevision)).rejects.toBeInstanceOf(
      DurableWriteError,
    );
    expect(waffle.text("/workspace/a.txt")).toBe("v3");

    // 6. Exclusive create clash returns written: false with current text & revision.
    mode = "ok";
    const clash = await service.writeDurable("a.txt", "exclusive", undefined);
    expect(clash).toEqual({
      written: false,
      currentText: "v3",
      currentRevision: recovered.nextRevision,
    });

    // 7. Exclusive create on free path succeeds.
    const created = await service.writeDurable("brand-new.txt", "fresh", undefined);
    expect(created.written).toBe(true);
    expect(waffle.text("/workspace/brand-new.txt")).toBe("fresh");
  } finally {
    service.dispose();
    waffle.dispose();
  }
});

function meteredFilesystem(filesystem: ProjectFilesystem, quota = 1024) {
  let inFlight = 0;
  let peak = 0;
  let calls = 0;

  async function track<T>(work: () => Promise<T>): Promise<T> {
    calls += 1;
    inFlight += 1;
    if (inFlight > peak) peak = inFlight;
    if (inFlight > quota) {
      inFlight -= 1;
      throw new Error("filesystem outstanding request quota exhausted");
    }
    try {
      await Promise.resolve();
      return await work();
    } finally {
      inFlight -= 1;
    }
  }

  const wrapped: ProjectFilesystem = {
    async bindRoot(rootPath) {
      const rooted = await track(() => filesystem.bindRoot(rootPath));
      return {
        path: rooted.path,
        stat: (path, options) => track(() => rooted.stat(path, options)),
        readFile: (path, options) => track(() => rooted.readFile(path, options)),
        mkdirp: (path, options) => track(() => rooted.mkdirp(path, options)),
        writeFile: (path, data, options) => track(() => rooted.writeFile(path, data, options)),
        writeFileDurable: (path, data, options) => track(() => rooted.writeFileDurable(path, data, options)),
        remove: (path, condition) => track(() => rooted.remove(path, condition)),
        move: (from, to, options) => track(() => rooted.move(from, to, options)),
      };
    },
    listFiles: (path) => track(() => filesystem.listFiles(path)),
    lookup: (path) => track(() => filesystem.lookup(path)),
    flush: () => track(() => filesystem.flush()),
  };

  return {
    filesystem: wrapped,
    get peak() {
      return peak;
    },
    get calls() {
      return calls;
    },
    resetPeak() {
      peak = 0;
    },
  };
}

function bulkEntries(count: number, prefix = "v1"): Record<string, string> {
  const files: Record<string, string> = {};
  for (let index = 0; index < count; index += 1) {
    const path = index < 300 ? `top-${index}.txt` : `dir-${Math.floor((index - 300) / 20)}/file-${index}.txt`;
    files[path] = `${prefix}:${index}`;
  }
  return files;
}

test("writeMany of 1,500 files bounds concurrent filesystem RPCs on both fresh and existing trees", async () => {
  const waffle = createWaffleTestFilesystem({ manualFlush: true });
  const metered = meteredFilesystem(waffle.filesystem);
  const service = createProjectFiles(metered.filesystem, noWatch);
  try {
    await service.writeMany(bulkEntries(1500, "v1"));
    expect(waffle.fileCount()).toBe(1500);
    expect(waffle.text("/workspace/top-0.txt")).toBe("v1:0");
    expect(waffle.text("/workspace/dir-59/file-1499.txt")).toBe("v1:1499");
    expect(metered.peak).toBeLessThanOrEqual(8);
    expect(metered.calls).toBeGreaterThan(1500);

    await waffle.finishFlushes();
    metered.resetPeak();
    await service.writeMany(bulkEntries(1500, "v2"));
    expect(waffle.fileCount()).toBe(1500);
    expect(waffle.text("/workspace/top-0.txt")).toBe("v2:0");
    expect(waffle.text("/workspace/dir-59/file-1499.txt")).toBe("v2:1499");
    expect(metered.peak).toBeLessThanOrEqual(8);
  } finally {
    service.dispose();
    waffle.dispose();
  }
});

test("a slow write does not hold back the rest of a bulk write: the next file starts as each one finishes", async () => {
  const waffle = createWaffleTestFilesystem();
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  const writtenBeforeSlow: string[] = [];
  let slowDone = false;
  const gated: ProjectFilesystem = {
    ...waffle.filesystem,
    async bindRoot(rootPath) {
      const rooted = await waffle.filesystem.bindRoot(rootPath);
      return {
        path: rooted.path,
        stat: (path, options) => rooted.stat(path, options),
        readFile: (path, options) => rooted.readFile(path, options),
        mkdirp: (path, options) => rooted.mkdirp(path, options),
        writeFileDurable: (path, data, options) => rooted.writeFileDurable(path, data, options),
        remove: (path, condition) => rooted.remove(path, condition),
        move: (from, to, options) => rooted.move(from, to, options),
        async writeFile(path, data, options) {
          if (path === "slow.txt") {
            await slowGate;
            slowDone = true;
          } else if (!slowDone) {
            writtenBeforeSlow.push(path);
          }
          return rooted.writeFile(path, data, options);
        },
      };
    },
  };
  const service = createProjectFiles(gated, noWatch);
  try {
    const files: Record<string, string> = { "slow.txt": "slow" };
    for (let index = 0; index < 100; index += 1) files[`fast-${index}.txt`] = `${index}`;
    const writing = service.writeMany(files);
    // Every other file is written while the slow one is still running. Bounded: a pool that
    // waited for the slow write would stop after the first few files and never get here.
    for (let tick = 0; tick < 1000 && writtenBeforeSlow.length < 100; tick += 1) {
      // oxlint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(writtenBeforeSlow).toHaveLength(100);
    releaseSlow();
    await writing;
    expect(waffle.fileCount()).toBe(101);
  } finally {
    releaseSlow();
    service.dispose();
    waffle.dispose();
  }
});

test("writeMany of 1,500 files still rejects atomically with bounded RPCs when the last path escapes", async () => {
  const waffle = createWaffleTestFilesystem({
    links: { "/workspace/out": "/etc" },
    directories: ["/etc"],
  });
  const metered = meteredFilesystem(waffle.filesystem);
  const service = createProjectFiles(metered.filesystem, noWatch);
  try {
    const files = { ...bulkEntries(1500), "out/escaped.txt": "bad" };
    await expect(service.writeMany(files)).rejects.toBeInstanceOf(ProjectPathError);
    expect(waffle.fileCount()).toBe(0);
    expect(metered.peak).toBeLessThanOrEqual(8);
  } finally {
    service.dispose();
    waffle.dispose();
  }
});

test("upload of 1,500 files bounds concurrent filesystem RPCs", async () => {
  const waffle = createWaffleTestFilesystem();
  const metered = meteredFilesystem(waffle.filesystem);
  const service = createProjectFiles(metered.filesystem, noWatch);
  try {
    const items = Object.entries(bulkEntries(1500)).map(([path, text]) => ({
      path,
      data: new Blob([text]),
    }));
    const result = await service.upload(items, "");
    expect(result.written).toHaveLength(1500);
    expect(result.skipped).toBe(0);
    expect(waffle.fileCount()).toBe(1500);
    expect(waffle.text("/workspace/dir-59/file-1499.txt")).toBe("v1:1499");
    expect(metered.peak).toBeLessThanOrEqual(8);
  } finally {
    service.dispose();
    waffle.dispose();
  }
});

test("size returns file byte length without reading bytes and rejects symlinks", async () => {
  const ctx = createSetup({
    links: { "/workspace/link.txt": "real.txt" },
    files: { "/workspace/real.txt": "hello world" },
  });
  try {
    expect(await ctx.service.size("real.txt")).toBe(11);
    expect(await ctx.service.size("missing.txt")).toBeUndefined();
    await expect(ctx.service.size("link.txt")).rejects.toBeInstanceOf(ProjectPathError);
  } finally {
    ctx.cleanup();
  }
});
