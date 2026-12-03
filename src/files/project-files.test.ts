import { expect, test } from "bun:test";
import { Errno, VfsErrnoError, type RootedFilesystem } from "@waffle-os/runtime";
import { ProjectPathError } from "../workspace/paths";
import { FolderGoneError } from "./errors";
import { createRootedPathCrawler } from "./path-index";
import {
  createProjectFiles,
  type ProjectFiles,
  type ProjectRoot,
  type ProjectWatchCallbacks,
} from "./project-files";
import type { DurableWriteResult } from "./service";
import {
  createTestProject,
  decorateProject,
  decorateRoot,
  rejectionOf,
  type TestProject,
  type TestProjectSetup,
} from "./test-project";
import { watchRoot } from "./watch";

const noWatch = () => () => {};
const later = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

function serviceOn(project: ProjectRoot, watch: Parameters<typeof createProjectFiles>[1] = noWatch) {
  return createProjectFiles(
    project,
    watch,
    createRootedPathCrawler(() => project.current()),
  );
}

function slowed(project: ProjectRoot, writeMs = 0): ProjectRoot {
  return decorateProject(project, (root) =>
    decorateRoot(root, {
      stat: async (path, options) => (await later(), root.stat(path, options)),
      readFile: async (path, options) => (await later(), root.readFile(path, options)),
      rename: async (from, to, options) => (await later(), root.rename(from, to, options)),
      mkdir: async (path, options) => (await later(writeMs), root.mkdir(path, options)),
      replaceFile: (async (path, stage, options) => (
        await later(writeMs),
        root.replaceFile(path, stage, options)
      )) as RootedFilesystem["replaceFile"],
      replaceContent: (async (path, stage, options) => (
        await later(writeMs),
        root.replaceContent(path, stage, options)
      )) as RootedFilesystem["replaceContent"],
    }),
  );
}

interface Setup extends TestProject {
  readonly service: ProjectFiles;
  /** What the service's watch was given: tests play Waffle's watch through it. */
  readonly watch: ProjectWatchCallbacks;
  /** Commits the volume and reports it as Waffle's durable watch batch would. */
  commit(): Promise<void>;
  cleanup(): Promise<void>;
}

async function createSetup(setup: TestProjectSetup = {}): Promise<Setup> {
  const project = await createTestProject(setup);
  let watch: ProjectWatchCallbacks | undefined;
  const service = serviceOn(project.bindProject(), (callbacks) => {
    watch = callbacks;
    return () => {};
  });
  if (!watch) throw new Error("the service did not start watching");
  const callbacks = watch;
  return {
    ...project,
    service,
    watch: callbacks,
    async commit() {
      for (const result of await project.filesystem.sync()) {
        if (result.kind === "durable") callbacks.onDurable?.(result.throughMutation);
      }
    },
    async cleanup() {
      service.dispose();
      await project.dispose();
    },
  };
}

async function fileCount(project: TestProject): Promise<number> {
  return (await project.allFiles()).length;
}

test("paths that are absolute or climb out of the project are refused and nothing is written", async () => {
  const ctx = await createSetup();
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
    expect(await fileCount(ctx)).toBe(0);
  } finally {
    await ctx.cleanup();
  }
});

test("files are written into directories that do not exist yet", async () => {
  const ctx = await createSetup();
  try {
    await ctx.service.write("src/deep/er/main.ts", "nested");
    await ctx.service.writeMany({ "pkg/a/one.ts": "1", "pkg/b/two.ts": "2", "top.ts": "3" });
    await ctx.service.mkdir("empty/inside");
    expect(await ctx.text("/workspace/src/deep/er/main.ts")).toBe("nested");
    expect(await ctx.text("/workspace/pkg/b/two.ts")).toBe("2");
    expect(await ctx.exists("/workspace/empty/inside")).toBe(true);
    expect(await ctx.service.read("not/there/at/all.ts")).toBeUndefined();
  } finally {
    await ctx.cleanup();
  }
});

test("a bulk write with one bad path writes none of its files", async () => {
  const ctx = await createSetup();
  try {
    const write = ctx.service.writeMany({ "src/ok.ts": "ok", "../../etc/evil": "evil" });
    expect(await rejectionOf(write)).toBeInstanceOf(ProjectPathError);
    expect(await fileCount(ctx)).toBe(0);
  } finally {
    await ctx.cleanup();
  }
});

test("a link that leaves the project is not written or read through", async () => {
  const ctx = await createSetup({
    links: { "/workspace/out": "/home/guest", "/workspace/up": "../etc" },
    directories: ["/home/guest", "/etc"],
    files: { "/home/guest/notes.txt": "private", "/etc/passwd": "root" },
  });
  try {
    expect(await rejectionOf(ctx.service.write("out/secret.txt", "x"))).toBeInstanceOf(ProjectPathError);
    expect(await rejectionOf(ctx.service.write("out/notes.txt", "x"))).toBeInstanceOf(ProjectPathError);
    expect(await rejectionOf(ctx.service.read("out/notes.txt"))).toBeInstanceOf(ProjectPathError);
    // `..` stops at the project root, so this names `/workspace/etc/passwd`, which is not there.
    expect(await ctx.service.read("up/passwd")).toBeUndefined();
    expect(await rejectionOf(ctx.service.write("up/passwd", "x"))).toBeInstanceOf(Error);
    expect(await rejectionOf(ctx.service.writeMany({ "a.txt": "a", "out/b.txt": "b" }))).toBeInstanceOf(
      ProjectPathError,
    );
    expect(await ctx.allFiles()).toEqual(["/etc/passwd", "/home/guest/notes.txt"]);
    expect(await ctx.text("/home/guest/notes.txt")).toBe("private");
    expect(await ctx.text("/etc/passwd")).toBe("root");
  } finally {
    await ctx.cleanup();
  }
});

test("a link whose target only looks inside the project when read as text is refused", async () => {
  const ctx = await createSetup({
    links: { "/workspace/l1": "/home/guest/x", "/workspace/l2": "l1/.." },
    directories: ["/home/guest/x"],
    files: { "/home/guest/existing.txt": "private" },
  });
  try {
    expect(await rejectionOf(ctx.service.write("l2/escaped.txt", "x"))).toBeInstanceOf(ProjectPathError);
    expect(await rejectionOf(ctx.service.write("l2/existing.txt", "x"))).toBeInstanceOf(ProjectPathError);
    expect(await rejectionOf(ctx.service.read("l2/existing.txt"))).toBeInstanceOf(ProjectPathError);
    expect(await rejectionOf(ctx.service.move("l2/existing.txt", "stolen.txt"))).toBeInstanceOf(
      ProjectPathError,
    );
    expect(await ctx.allFiles()).toEqual(["/home/guest/existing.txt"]);
    expect(await ctx.text("/home/guest/existing.txt")).toBe("private");
  } finally {
    await ctx.cleanup();
  }
});

test("a directory link that stays inside the project is followed for files that exist", async () => {
  const ctx = await createSetup({
    links: { "/workspace/alias": "src" },
    files: { "/workspace/src/main.ts": "old" },
  });
  try {
    expect(await ctx.service.read("alias/main.ts")).toBe("old");
    await ctx.service.write("alias/main.ts", "new");
    expect(await ctx.text("/workspace/src/main.ts")).toBe("new");
  } finally {
    await ctx.cleanup();
  }
});

test("a link is never the entry read or written, and direct or nested creation under a directory link is refused", async () => {
  const ctx = await createSetup({
    links: { "/workspace/link.txt": "real.txt", "/workspace/alias": "src" },
    directories: ["/workspace/src"],
    files: { "/workspace/real.txt": "real", "/workspace/old.ts": "old" },
  });
  try {
    expect(await rejectionOf(ctx.service.read("link.txt"))).toBeInstanceOf(ProjectPathError);
    expect(await rejectionOf(ctx.service.write("link.txt", "x"))).toBeInstanceOf(ProjectPathError);
    expect(await rejectionOf(ctx.service.write("alias/new.ts", "x"))).toBeInstanceOf(ProjectPathError);
    expect(await rejectionOf(ctx.service.write("alias/newdir/file.ts", "x"))).toBeInstanceOf(
      ProjectPathError,
    );
    expect(await rejectionOf(ctx.service.mkdir("alias/deeper"))).toBeInstanceOf(ProjectPathError);
    expect(await rejectionOf(ctx.service.mkdir("alias/a/b"))).toBeInstanceOf(ProjectPathError);
    expect(await rejectionOf(ctx.service.move("old.ts", "alias/new.ts"))).toBeInstanceOf(ProjectPathError);
    expect(await rejectionOf(ctx.service.move("old.ts", "alias/newdir/new.ts"))).toBeInstanceOf(
      ProjectPathError,
    );
    expect(await ctx.text("/workspace/real.txt")).toBe("real");
    expect(await ctx.text("/workspace/old.ts")).toBe("old");
    expect(await ctx.allFiles()).toEqual(["/workspace/old.ts", "/workspace/real.txt"]);
  } finally {
    await ctx.cleanup();
  }
});

test("whole-batch preflight rejects writeMany and upload with zero writes when a later entry creates under a symlink", async () => {
  const ctx = await createSetup({
    links: { "/workspace/alias": "src" },
    directories: ["/workspace/src"],
  });
  try {
    expect(
      await rejectionOf(
        ctx.service.writeMany({
          "ok-first.ts": "should not write",
          "alias/new.ts": "disallowed",
        }),
      ),
    ).toBeInstanceOf(ProjectPathError);
    expect(await ctx.hasFile("/workspace/ok-first.ts")).toBe(false);

    expect(
      await rejectionOf(
        ctx.service.upload(
          [
            { path: "ok-upload.ts", data: new Blob(["should not write"]) },
            { path: "alias/newdir/file.ts", data: new Blob(["disallowed"]) },
          ],
          "",
        ),
      ),
    ).toBeInstanceOf(ProjectPathError);
    expect(await ctx.hasFile("/workspace/ok-upload.ts")).toBe(false);
    expect(await fileCount(ctx)).toBe(0);
  } finally {
    await ctx.cleanup();
  }
});

test("an absolute link is refused even when it names a folder inside the project, and the upload writes nothing", async () => {
  const ctx = await createSetup({
    links: { "/workspace/container/alias": "/workspace/sibling" },
    directories: ["/workspace/sibling/deep"],
    files: { "/workspace/container/ordinary.txt": "ordinary" },
  });
  try {
    const upload = ctx.service.upload(
      [
        { path: "ordinary.txt", data: new Blob(["new ordinary"]) },
        { path: "alias/deep/notes.txt", data: new Blob(["from upload"]) },
      ],
      "container",
    );
    expect(await rejectionOf(upload)).toBeInstanceOf(ProjectPathError);
    expect(await ctx.text("/workspace/container/ordinary.txt")).toBe("ordinary");
    expect(await ctx.hasFile("/workspace/sibling/deep/notes.txt")).toBe(false);
  } finally {
    await ctx.cleanup();
  }
});

test("a link itself can be removed, wherever it points", async () => {
  const ctx = await createSetup({
    links: { "/workspace/out": "/home/guest" },
    directories: ["/home/guest"],
    files: { "/home/guest/keep.txt": "kept" },
  });
  try {
    expect(await ctx.service.remove("out")).toBeUndefined();
    expect(await ctx.service.exists("out")).toBe(false);
    expect(await ctx.text("/home/guest/keep.txt")).toBe("kept");
  } finally {
    await ctx.cleanup();
  }
});

test("a loop of links fails instead of being followed forever", async () => {
  const ctx = await createSetup({ links: { "/workspace/a": "b", "/workspace/b": "a" } });
  try {
    expect(await rejectionOf(ctx.service.read("a/file"))).toBeInstanceOf(Error);
    expect(await rejectionOf(ctx.service.write("a/file", "x"))).toBeInstanceOf(Error);
    expect(await fileCount(ctx)).toBe(0);
  } finally {
    await ctx.cleanup();
  }
});

test("the state is `saving` from the start of a write until Waffle reports it durable on the watch", async () => {
  const project = await createTestProject();
  const root = project.bindProject();
  const service = serviceOn(root, (callbacks) => watchRoot({ ...callbacks, resyncOnFirstOpen: true }));
  try {
    await waitFor(() => service.saveState.getSnapshot() === "saved");
    const writing = service.write("a.txt", "one");
    expect(service.saveState.getSnapshot()).toBe("saving");
    await writing;
    // Waffle commits once the namespace is quiet and reports it as a durable batch.
    await waitFor(() => service.saveState.getSnapshot() === "saved");
    expect(await service.saved()).toBeUndefined();
    expect(await project.text("/workspace/a.txt")).toBe("one");
  } finally {
    service.dispose();
    await project.dispose();
  }
});

async function waitFor(condition: () => boolean | Promise<boolean>, capMs = 10_000): Promise<void> {
  const deadline = Date.now() + capMs;
  // oxlint-disable-next-line no-await-in-loop
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition did not hold before the cap");
    // Polling a condition: each check waits for the one before it.
    // oxlint-disable-next-line no-await-in-loop
    await later(10);
  }
}

test("a change in a heavy folder (node_modules) still has to be saved but does not refresh the explorer", async () => {
  const ctx = await createSetup();
  try {
    const before = ctx.service.revision.getSnapshot();
    ctx.watch.onMutation?.(7n);
    ctx.watch.onUpdate([{ type: "change", name: "node_modules/react/index.js" }]);
    expect(ctx.service.saveState.getSnapshot()).toBe("saving");
    ctx.watch.onDurable?.(7n);
    expect(ctx.service.saveState.getSnapshot()).toBe("saved");
    await later(80);
    expect(ctx.service.revision.getSnapshot()).toBe(before);
  } finally {
    await ctx.cleanup();
  }
});

test("a write is skipped when the file changed since it was read", async () => {
  const ctx = await createSetup();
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
    expect(await ctx.text("/workspace/a.txt")).toBe("from the shell");

    const updated = await ctx.service.writeDurable("a.txt", "mine", current!.version);
    expect(updated.written).toBe(true);
    expect(await ctx.text("/workspace/a.txt")).toBe("mine");
    const created = await ctx.service.writeDurable("new.txt", "fresh", undefined);
    expect(created.written).toBe(true);
  } finally {
    await ctx.cleanup();
  }
});

test("a write expecting no file never replaces one that appeared after the check", async () => {
  const project = await createTestProject();
  let raced = false;
  const racing = decorateProject(project.bindProject(), (root) =>
    decorateRoot(root, {
      replaceFile: (async (path, stage, options) => {
        if (path === "new.txt" && !raced) {
          raced = true;
          await project.writeRaw("/workspace/new.txt", "from the shell");
        }
        return root.replaceFile(path, stage, options);
      }) as RootedFilesystem["replaceFile"],
    }),
  );
  const service = serviceOn(racing);
  try {
    const outcome = await service.writeDurable("new.txt", "mine", undefined);
    expect(raced).toBe(true);
    expect(outcome.written).toBe(false);
    if (!outcome.written) expect(outcome.currentText).toBe("from the shell");
    expect(await project.text("/workspace/new.txt")).toBe("from the shell");
  } finally {
    service.dispose();
    await project.dispose();
  }
});

test("after the workspace moved to another tab every write is refused", async () => {
  const ctx = await createSetup();
  try {
    ctx.service.revoke(new Error("This workspace is open in another tab"));

    expect(ctx.service.writable.getSnapshot()).toBe(false);
    expect(ctx.service.saveState.getSnapshot()).toBe("failed");
    expect(String(await rejectionOf(ctx.service.write("a.txt", "late")))).toContain("another tab");
    expect(String(await rejectionOf(ctx.service.saved()))).toContain("another tab");
    expect(await fileCount(ctx)).toBe(0);
  } finally {
    await ctx.cleanup();
  }
});

/** Two services on one filesystem, each with its own binding: two tabs' views. */
async function twoServices(setup: TestProjectSetup, firstWriteMs = 0) {
  const project = await createTestProject(setup);
  const first = serviceOn(slowed(project.bindProject(), firstWriteMs));
  const second = serviceOn(slowed(project.bindProject()));
  return {
    project,
    first,
    second,
    async cleanup() {
      first.dispose();
      second.dispose();
      await project.dispose();
    },
  };
}

test("of two overlapping conditional saves from two tabs, the second sees the first", async () => {
  const ctx = await twoServices({ files: { "/workspace/shared.txt": "base\n" } });
  try {
    const initial = await ctx.first.readVersioned("shared.txt");
    const outcomes = await Promise.all([
      ctx.first.writeDurable("shared.txt", "base\nfirst tab", initial!.version),
      ctx.second.writeDurable("shared.txt", "base\nsecond tab", initial!.version),
    ]);

    expect(outcomes.filter((outcome) => outcome.written)).toHaveLength(1);
    const refused = outcomes.find((outcome) => !outcome.written);
    expect(refused?.written).toBe(false);
    if (refused && !refused.written) {
      expect(refused.currentText).toBe(await ctx.project.text("/workspace/shared.txt"));
    }
  } finally {
    await ctx.cleanup();
  }
});

test("of two overlapping moves to one free name, the second fails and keeps its source", async () => {
  const ctx = await twoServices({
    files: { "/workspace/a.txt": "first payload", "/workspace/b.txt": "second payload" },
  });
  try {
    const moves = await Promise.allSettled([
      ctx.first.move("a.txt", "out.txt"),
      ctx.second.move("b.txt", "out.txt"),
    ]);

    expect(moves.map((move) => move.status).toSorted()).toEqual(["fulfilled", "rejected"]);
    const lost = moves[0].status === "rejected" ? "/workspace/a.txt" : "/workspace/b.txt";
    expect(await ctx.project.hasFile(lost)).toBe(true);
    expect(await ctx.project.text("/workspace/out.txt")).not.toBe(await ctx.project.text(lost));
  } finally {
    await ctx.cleanup();
  }
});

async function runSaveRace(
  secondAction: (second: ProjectFiles) => Promise<unknown>,
  verify: (project: TestProject, save: DurableWriteResult) => Promise<void>,
): Promise<void> {
  const ctx = await twoServices({ files: { "/workspace/src/file.txt": "old" } }, 25);
  try {
    const initial = await ctx.first.readVersioned("src/file.txt");
    const [save] = await Promise.all([
      ctx.first.writeDurable("src/file.txt", "new", initial!.version),
      secondAction(ctx.second),
    ]);
    await verify(ctx.project, save);
  } finally {
    await ctx.cleanup();
  }
}

test("a save racing another tab's delete of its folder never brings the folder back", async () => {
  await runSaveRace(
    (second) => second.remove("src"),
    async (project, save) => {
      expect(await project.hasFile("/workspace/src/file.txt")).toBe(false);
      expect(await project.exists("/workspace/src")).toBe(false);
      if (!save.written) expect(save.currentText).toBeUndefined();
    },
  );
});

test("a save racing another tab's move of its folder lands in the moved folder or is a conflict", async () => {
  await runSaveRace(
    (second) => second.move("src", "moved"),
    async (project, save) => {
      expect(await project.hasFile("/workspace/src/file.txt")).toBe(false);
      const moved = await project.text("/workspace/moved/file.txt");
      expect(moved).toBe(save.written ? "new" : "old");
    },
  );
});

test("two saves of one file through a folder link and its target: one lands, one is a conflict", async () => {
  const ctx = await twoServices({
    links: { "/workspace/alias": "real" },
    files: { "/workspace/real/sub/file.txt": "base" },
  });
  try {
    const initial = await ctx.first.readVersioned("real/sub/file.txt");
    const outcomes = await Promise.all([
      ctx.first.writeDurable("real/sub/file.txt", "through the folder", initial!.version),
      ctx.second.writeDurable("alias/sub/file.txt", "through the link", initial!.version),
    ]);

    expect(outcomes.filter((outcome) => outcome.written)).toHaveLength(1);
  } finally {
    await ctx.cleanup();
  }
});

test("two moves to one free name spelled through a folder link and its target: one fails", async () => {
  const ctx = await twoServices({
    links: { "/workspace/alias": "real" },
    directories: ["/workspace/real/sub"],
    files: { "/workspace/a.txt": "first payload", "/workspace/b.txt": "second payload" },
  });
  try {
    const moves = await Promise.allSettled([
      ctx.first.move("a.txt", "real/sub/out.txt"),
      ctx.second.move("b.txt", "alias/sub/out.txt"),
    ]);

    expect(moves.map((move) => move.status).toSorted()).toEqual(["fulfilled", "rejected"]);
    const kept = moves[0].status === "rejected" ? "/workspace/a.txt" : "/workspace/b.txt";
    expect(await ctx.project.hasFile(kept)).toBe(true);
  } finally {
    await ctx.cleanup();
  }
});

/** A service whose root runs `before` ahead of the publication of `path`. */
async function gatedService(
  setup: TestProjectSetup,
  path: string,
  before: (project: TestProject) => Promise<void>,
) {
  const project = await createTestProject(setup);
  const gate = async (published: unknown) => {
    if (published === path) await before(project);
  };
  const gated = decorateProject(project.bindProject(), (root) =>
    decorateRoot(root, {
      replaceFile: (async (target, stage, options) => {
        await gate(target);
        return root.replaceFile(target, stage, options);
      }) as RootedFilesystem["replaceFile"],
      replaceContent: (async (target, stage, options) => {
        await gate(target);
        return root.replaceContent(target, stage, options);
      }) as RootedFilesystem["replaceContent"],
    }),
  );
  const service = serviceOn(gated);
  return {
    project,
    service,
    async cleanup() {
      service.dispose();
      await project.dispose();
    },
  };
}

test("a write whose parent folder was deleted before commit fails with FolderGoneError without recreating it", async () => {
  const ctx = await gatedService({ files: { "/workspace/src/file.txt": "old" } }, "src/file.txt", (project) =>
    project.removeRaw("/workspace/src"),
  );
  try {
    expect(await rejectionOf(ctx.service.write("src/file.txt", "new"))).toBeInstanceOf(FolderGoneError);
    expect(await ctx.project.exists("/workspace/src")).toBe(false);
  } finally {
    await ctx.cleanup();
  }
});

test("a folder deleted and made again before the write commits fails with FolderGoneError", async () => {
  const ctx = await gatedService(
    { files: { "/workspace/src/file.txt": "old" } },
    "src/file.txt",
    async (project) => {
      await project.removeRaw("/workspace/src");
      await project.mkdirRaw("/workspace/src");
    },
  );
  try {
    expect(await rejectionOf(ctx.service.write("src/file.txt", "new"))).toBeInstanceOf(FolderGoneError);
    expect(await ctx.project.hasFile("/workspace/src/file.txt")).toBe(false);
  } finally {
    await ctx.cleanup();
  }
});

test("nested upload whose deeper parent (container/deep) is deleted before commit fails with FolderGoneError without resurrecting it", async () => {
  const ctx = await gatedService(
    { directories: ["/workspace/container/deep"] },
    "container/deep/file.txt",
    (project) => project.removeRaw("/workspace/container/deep"),
  );
  try {
    expect(
      await rejectionOf(
        ctx.service.upload([{ path: "deep/file.txt", data: new Blob(["payload"]) }], "container"),
      ),
    ).toBeInstanceOf(FolderGoneError);
    expect(await ctx.project.exists("/workspace/container/deep")).toBe(false);
  } finally {
    await ctx.cleanup();
  }
});

test("a failed upload stops new work and publishes partial writes", async () => {
  const ctx = await createSetup({ directories: ["/workspace/docs"] });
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

    await waitFor(() => ctx.hasFile("/workspace/docs/done.txt"));
    expect(await ctx.text("/workspace/docs/done.txt")).toBe("already written");
    badRead.reject(new Error("source file disappeared"));
    await later(15);
    slowRead.resolve(new TextEncoder().encode("late sibling").buffer);

    const error = await upload;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("source file disappeared");
    expect(await ctx.hasFile("/workspace/docs/slow.txt")).toBe(false);
    expect(ctx.service.saveState.getSnapshot()).toBe("saving");
    expect(edits).toEqual([["docs/done.txt"]]);
    await later(70);
    expect(changes.flat()).toContain("docs/done.txt");
    await ctx.commit();
    expect(ctx.service.saveState.getSnapshot()).toBe("saved");
  } finally {
    await ctx.cleanup();
  }
});

function symlinkChainSetup(length: number): TestProjectSetup {
  const links: Record<string, string> = {};
  for (let index = 1; index < length; index += 1) {
    links[`/workspace/chain/l${index}`] = `l${index + 1}`;
  }
  links[`/workspace/chain/l${length}`] = "../target";
  return {
    links,
    directories: ["/workspace/chain"],
    files: { "/workspace/target/notes.txt": "before" },
  };
}

test("a bulk write succeeds on a 40-hop symlink chain and fails closed on a 41-hop chain", async () => {
  const forty = await createSetup(symlinkChainSetup(40));
  try {
    await forty.service.writeMany({ "chain/l1/notes.txt": "forty" });
    expect(await forty.text("/workspace/target/notes.txt")).toBe("forty");
  } finally {
    await forty.cleanup();
  }

  const fortyOne = await createSetup(symlinkChainSetup(41));
  try {
    expect(
      await rejectionOf(fortyOne.service.writeMany({ "chain/l1/notes.txt": "too deep" })),
    ).toBeInstanceOf(Error);
    expect(await fortyOne.text("/workspace/target/notes.txt")).toBe("before");
  } finally {
    await fortyOne.cleanup();
  }
});

/**
 * A service whose root publishes content through `replaceContent` as `fault` says: commit and then
 * lose the reply, fail before committing, or answer normally. `reconcile` can be made to fail.
 */
async function faultyService(setup: TestProjectSetup) {
  const project = await createTestProject(setup);
  const state = {
    fault: "none" as "none" | "lost-reply" | "not-committed",
    reconcileFails: false,
  };
  const faulty = decorateProject(project.bindProject(), (root) =>
    decorateRoot(root, {
      replaceContent: (async (path, stage, options) => {
        if (state.fault === "not-committed") throw new VfsErrnoError(Errno.EIO, "disk went away");
        const published = await root.replaceContent(path, stage, options);
        if (state.fault === "lost-reply") throw new Error("the kernel worker's reply was lost");
        return published;
      }) as RootedFilesystem["replaceContent"],
      reconcile: async (operation) => {
        if (state.reconcileFails) throw new Error("reconcile is unavailable");
        return root.reconcile(operation);
      },
    }),
  );
  const service = serviceOn(faulty);
  return {
    project,
    service,
    state,
    async cleanup() {
      service.dispose();
      await project.dispose();
    },
  };
}

test("writeDurable reports its receipt, reconciles a lost reply, and fails only an unknown outcome", async () => {
  const ctx = await faultyService({ files: { "/workspace/a.txt": "v1" } });
  const { service, project, state } = ctx;
  try {
    const initial = await service.readVersioned("a.txt");
    expect(initial?.text).toBe("v1");

    // A durable save: its receipt is the watermark, so the state is saved at once.
    const first = await service.writeDurable("a.txt", "v2", initial!.version);
    expect(first.written).toBe(true);
    if (!first.written) return;
    expect(service.saveState.getSnapshot()).toBe("saved");

    // A stale revision is a conflict with the latest text and revision.
    expect(await service.writeDurable("a.txt", "stale", initial!.version)).toEqual({
      written: false,
      currentText: "v2",
      currentRevision: first.nextRevision,
    });

    // The save committed but its reply was lost: `reconcile` finds the receipt.
    state.fault = "lost-reply";
    const reconciled = await service.writeDurable("a.txt", "v3", first.nextRevision);
    expect(reconciled.written).toBe(true);
    if (!reconciled.written) return;
    expect(await project.text("/workspace/a.txt")).toBe("v3");
    expect(service.saveState.getSnapshot()).toBe("saved");
    expect((await service.readVersioned("a.txt"))?.version).toBe(reconciled.nextRevision);

    // A save the volume never committed fails, and nothing is left unaccounted for.
    state.fault = "not-committed";
    expect(await rejectionOf(service.writeDurable("a.txt", "v4", reconciled.nextRevision))).toBeInstanceOf(
      Error,
    );
    expect(await project.text("/workspace/a.txt")).toBe("v3");
    expect(service.saveState.getSnapshot()).toBe("saved");

    // When even `reconcile` cannot tell, the outcome is unknown and the state says failed.
    state.fault = "lost-reply";
    state.reconcileFails = true;
    expect(await rejectionOf(service.writeDurable("a.txt", "v5", reconciled.nextRevision))).toBeInstanceOf(
      Error,
    );
    expect(service.saveState.getSnapshot()).toBe("failed");

    // A later durable save that lands clears it.
    state.fault = "none";
    state.reconcileFails = false;
    const latest = await service.readVersioned("a.txt");
    const recovered = await service.writeDurable("a.txt", "v6", latest!.version);
    expect(recovered.written).toBe(true);
    expect(service.saveState.getSnapshot()).toBe("saved");

    // Creating where a file already is: a conflict with what is there.
    const clash = await service.writeDurable("a.txt", "exclusive", undefined);
    expect(clash).toMatchObject({ written: false, currentText: "v6" });

    const created = await service.writeDurable("brand-new.txt", "fresh", undefined);
    expect(created.written).toBe(true);
    expect(await project.text("/workspace/brand-new.txt")).toBe("fresh");
  } finally {
    await ctx.cleanup();
  }
});

/** Counts the calls on every root the project hands out, and how many run at once. */
function metered(project: ProjectRoot) {
  let inFlight = 0;
  let peak = 0;
  let calls = 0;
  const track = async (work: () => Promise<unknown>): Promise<unknown> => {
    calls += 1;
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    try {
      return await work();
    } finally {
      inFlight -= 1;
    }
  };
  const meter = (root: RootedFilesystem): RootedFilesystem =>
    new Proxy(root, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key, target);
        if (typeof value !== "function" || key === "readdir" || key === "watch") {
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (...args: unknown[]) => track(() => Promise.resolve(value.apply(target, args)));
      },
    });
  return {
    project: decorateProject(project, meter),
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

/** Each write is a stat, a stage and a publication: a batch of 8 keeps a few dozen calls in flight. */
const MAX_IN_FLIGHT = 8 * 4;

test("writeMany of 1,500 files bounds concurrent filesystem calls on both fresh and existing trees", async () => {
  const project = await createTestProject();
  const meter = metered(project.bindProject());
  const service = serviceOn(meter.project);
  try {
    await service.writeMany(bulkEntries(1500, "v1"));
    expect(await fileCount(project)).toBe(1500);
    expect(await project.text("/workspace/top-0.txt")).toBe("v1:0");
    expect(await project.text("/workspace/dir-59/file-1499.txt")).toBe("v1:1499");
    expect(meter.peak).toBeLessThanOrEqual(MAX_IN_FLIGHT);
    expect(meter.calls).toBeGreaterThan(1500);

    meter.resetPeak();
    await service.writeMany(bulkEntries(1500, "v2"));
    expect(await fileCount(project)).toBe(1500);
    expect(await project.text("/workspace/top-0.txt")).toBe("v2:0");
    expect(await project.text("/workspace/dir-59/file-1499.txt")).toBe("v2:1499");
    expect(meter.peak).toBeLessThanOrEqual(MAX_IN_FLIGHT);
  } finally {
    service.dispose();
    await project.dispose();
  }
}, 60_000);

test("writeMany of 1,500 files still rejects atomically with bounded calls when the last path escapes", async () => {
  const project = await createTestProject({ links: { "/workspace/out": "/etc" }, directories: ["/etc"] });
  const meter = metered(project.bindProject());
  const service = serviceOn(meter.project);
  try {
    const files = { ...bulkEntries(1500), "out/escaped.txt": "bad" };
    expect(await rejectionOf(service.writeMany(files))).toBeInstanceOf(ProjectPathError);
    expect(await fileCount(project)).toBe(0);
    expect(meter.peak).toBeLessThanOrEqual(MAX_IN_FLIGHT);
  } finally {
    service.dispose();
    await project.dispose();
  }
}, 60_000);

test("upload of 1,500 files bounds concurrent filesystem calls", async () => {
  const project = await createTestProject();
  const meter = metered(project.bindProject());
  const service = serviceOn(meter.project);
  try {
    const items = Object.entries(bulkEntries(1500)).map(([path, text]) => ({
      path,
      data: new Blob([text]),
    }));
    const result = await service.upload(items, "");
    expect(result.written).toHaveLength(1500);
    expect(result.skipped).toBe(0);
    expect(await fileCount(project)).toBe(1500);
    expect(await project.text("/workspace/dir-59/file-1499.txt")).toBe("v1:1499");
    expect(meter.peak).toBeLessThanOrEqual(MAX_IN_FLIGHT);
  } finally {
    service.dispose();
    await project.dispose();
  }
}, 60_000);

test("size returns file byte length without reading bytes and rejects symlinks", async () => {
  const ctx = await createSetup({
    links: { "/workspace/link.txt": "real.txt" },
    files: { "/workspace/real.txt": "hello world" },
  });
  try {
    expect(await ctx.service.size("real.txt")).toBe(11);
    expect(await ctx.service.size("missing.txt")).toBeUndefined();
    expect(await rejectionOf(ctx.service.size("link.txt"))).toBeInstanceOf(ProjectPathError);
  } finally {
    await ctx.cleanup();
  }
});
