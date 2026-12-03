import { expect, test } from "bun:test";
import { inflateRawSync } from "node:zlib";
import { Errno, VfsErrnoError } from "@waffle-os/runtime";
import { readEntries } from "../lib/fs/rooted";
import { ProjectPathError } from "../workspace/paths";
import { DestinationExistsError, MoveIntoItselfError } from "./errors";
import { createRootedPathCrawler } from "./path-index";
import { createProjectFiles, type ProjectRoot, type ProjectWatchCallbacks } from "./project-files";
import type { FileChange } from "./service";
import { createTestProject, decorateProject, decorateRoot, rejectionOf } from "./test-project";

/** The service on Waffle's test filesystem, plus a way to play its watch. */
async function setup(decorate?: (project: ProjectRoot) => ProjectRoot) {
  const project = await createTestProject();
  const binding = decorate ? decorate(project.bindProject()) : project.bindProject();
  let watch: ProjectWatchCallbacks | undefined;
  const service = createProjectFiles(
    binding,
    (callbacks) => {
      watch = callbacks;
      return () => {};
    },
    createRootedPathCrawler(() => binding.current()),
  );
  const next = () => new Promise<FileChange>((resolve) => service.subscribe(resolve));
  const listDirs = async (): Promise<string[]> => {
    const dirs: string[] = [];
    const visit = async (path: string): Promise<void> => {
      dirs.push(path);
      const children = (await readEntries(project.host, path)).filter((entry) => entry.kind === "directory");
      await Promise.all(children.map((entry) => visit(`${path}/${new TextDecoder().decode(entry.name)}`)));
    };
    await visit("workspace");
    return dirs.toSorted();
  };
  return {
    ...project,
    service,
    listDirs,
    /** Watch events named relative to the project root; `null` is a change it cannot name. */
    emit(...names: (string | null)[]) {
      if (names.includes(null)) return watch?.onUpdate("resync");
      watch?.onUpdate(names.map((name) => ({ type: "change" as const, name: name ?? "" })));
    },
    /** Commits the volume and reports it as Waffle's durable watch batch would. */
    async commit() {
      for (const result of await project.filesystem.sync()) {
        if (result.kind === "durable") watch?.onDurable?.(result.throughMutation);
      }
    },
    next,
    async dispose() {
      service.dispose();
      await project.dispose();
    },
  };
}

test("a directory lists folders first, including empty ones, and hides Sprockt's own directory", async () => {
  const { service, dispose } = await setup();
  try {
    await service.writeMany({
      "b.txt": "b",
      "a.txt": "a",
      "src/main.ts": "m",
    });
    await service.mkdir("empty");
    expect(await service.readdir("")).toEqual([
      { name: "empty", kind: "directory" },
      { name: "src", kind: "directory" },
      { name: "a.txt", kind: "file" },
      { name: "b.txt", kind: "file" },
    ]);
    expect(await service.readdir("src")).toEqual([{ name: "main.ts", kind: "file" }]);
    expect(await service.readdir("empty")).toEqual([]);
  } finally {
    await dispose();
  }
});

test("listing something that is missing, or is a file, gives undefined; a path outside the project is refused", async () => {
  const { service, dispose } = await setup();
  try {
    await service.write("a.txt", "a");
    expect(await service.readdir("nope")).toBeUndefined();
    expect(await service.readdir("a.txt")).toBeUndefined();
    expect(await rejectionOf(service.readdir("../etc"))).toBeInstanceOf(ProjectPathError);
  } finally {
    await dispose();
  }
});

test("node_modules and .git are listed as folders but stay out of the flat file list", async () => {
  const { service, dispose } = await setup();
  try {
    await service.writeMany({
      "node_modules/x/index.js": "x",
      ".git/HEAD": "ref",
      "a.txt": "a",
    });
    const names = (await service.readdir(""))?.map((entry) => entry.name);
    expect(names).toEqual([".git", "node_modules", "a.txt"]);
    expect(await service.list()).toEqual(["a.txt"]);
  } finally {
    await dispose();
  }
});

test("an upload writes files and folders under the directory, replacing files that exist", async () => {
  const { service, text, dispose } = await setup();
  try {
    await service.write("docs/a.txt", "old");
    const result = await service.upload(
      [
        { path: "a.txt", data: new Blob(["new"]) },
        { path: "pics/logo.svg", data: new Blob(["<svg/>"]) },
        { path: "empty-folder" },
      ],
      "docs",
    );
    expect(result.skipped).toBe(0);
    expect(result.written.toSorted()).toEqual(["docs/a.txt", "docs/empty-folder", "docs/pics/logo.svg"]);
    expect(await text("/workspace/docs/a.txt")).toBe("new");
    expect(await text("/workspace/docs/pics/logo.svg")).toBe("<svg/>");
    expect((await service.readdir("docs/empty-folder"))?.length).toBe(0);
  } finally {
    await dispose();
  }
});

test("an upload leaves out unsafe paths and anything inside node_modules or .git", async () => {
  const { service, allFiles, dispose } = await setup();
  try {
    const blob = new Blob(["x"]);
    const result = await service.upload(
      [
        { path: "../escape.txt", data: blob },
        { path: "/etc/absolute.txt", data: blob },
        { path: "a//b.txt", data: blob },
        { path: "a\\b.txt", data: blob },
        { path: "site/node_modules/dep/i.js", data: blob },
        { path: ".git/HEAD", data: blob },
        { path: "ok.txt", data: blob },
      ],
      "",
    );
    expect(result.skipped).toBe(6);
    expect(result.written).toEqual(["ok.txt"]);
    expect(await allFiles()).toEqual(["/workspace/ok.txt"]);
  } finally {
    await dispose();
  }
});

test("an upload into a directory outside the project is refused and writes nothing", async () => {
  const { service, allFiles, dispose } = await setup();
  try {
    expect(
      await rejectionOf(service.upload([{ path: "a.txt", data: new Blob(["x"]) }], "../outside")),
    ).toBeInstanceOf(ProjectPathError);
    expect(await allFiles()).toEqual([]);
  } finally {
    await dispose();
  }
});

test("subscribers hear which paths changed, once per burst, and moves say where files went", async () => {
  const { service, next, dispose } = await setup();
  try {
    const burst = next();
    await service.write("src/a.ts", "a");
    await service.mkdir("docs");
    expect(await burst).toEqual({ paths: ["src/a.ts", "docs"], reset: false, moves: [], removed: [] });

    const moved = next();
    await service.move("src/a.ts", "src/b.ts");
    expect(await moved).toEqual({
      paths: ["src/a.ts", "src/b.ts"],
      reset: false,
      moves: [{ from: "src/a.ts", to: "src/b.ts", operation: 1 }],
      removed: [],
    });

    const removed = next();
    await service.remove("src/b.ts");
    expect(await removed).toEqual({ paths: ["src/b.ts"], reset: false, moves: [], removed: ["src/b.ts"] });
  } finally {
    await dispose();
  }
});

test("moving a folder reports the folder and every file inside it, at any depth", async () => {
  const { service, next, dispose } = await setup();
  try {
    await service.writeMany({ "app/a.ts": "a", "app/deep/er/b.ts": "b", "other.txt": "o" });
    const moved = next();
    await service.move("app", "lib/renamed");
    const change = await moved;
    expect(change.moves.toSorted((a, b) => (a.from < b.from ? -1 : 1))).toEqual([
      { from: "app", to: "lib/renamed", operation: 1 },
      { from: "app/a.ts", to: "lib/renamed/a.ts", operation: 1 },
      { from: "app/deep/er/b.ts", to: "lib/renamed/deep/er/b.ts", operation: 1 },
    ]);
    // The folder itself comes first: the entry a reader applies.
    expect(change.moves[0]).toEqual({ from: "app", to: "lib/renamed", operation: 1 });
    expect((await service.list()).toSorted()).toEqual([
      "lib/renamed/a.ts",
      "lib/renamed/deep/er/b.ts",
      "other.txt",
    ]);
  } finally {
    await dispose();
  }
});

test("deleting a folder reports the folder and every file that was inside it", async () => {
  const { service, next, dispose } = await setup();
  try {
    await service.writeMany({ "app/a.ts": "a", "app/deep/b.ts": "b", "keep.txt": "k" });
    const removed = next();
    await service.remove("app");
    expect((await removed).removed.toSorted()).toEqual(["app", "app/a.ts", "app/deep/b.ts"]);
  } finally {
    await dispose();
  }
});

test("create never replaces: a name taken by a file or a folder is refused and its bytes are kept", async () => {
  const { service, text, dispose } = await setup();
  try {
    await service.write("a.txt", "precious");
    await service.mkdir("dir");
    expect(await rejectionOf(service.create("a.txt"))).toBeInstanceOf(DestinationExistsError);
    expect(await rejectionOf(service.create("dir"))).toBeInstanceOf(DestinationExistsError);
    expect(await text("/workspace/a.txt")).toBe("precious");
    await service.create("new/b.txt", "fresh");
    expect(await text("/workspace/new/b.txt")).toBe("fresh");
  } finally {
    await dispose();
  }
});

test("a move onto an existing name is refused and both sides are untouched", async () => {
  const { service, text, dispose } = await setup();
  try {
    await service.writeMany({ "from.txt": "source", "to.txt": "target", "dir/x.txt": "x" });
    expect(await rejectionOf(service.move("from.txt", "to.txt"))).toBeInstanceOf(DestinationExistsError);
    expect(await rejectionOf(service.move("from.txt", "dir"))).toBeInstanceOf(DestinationExistsError);
    expect(await text("/workspace/from.txt")).toBe("source");
    expect(await text("/workspace/to.txt")).toBe("target");
  } finally {
    await dispose();
  }
});

test("a folder cannot move into itself, and the refusal creates no directories", async () => {
  const { service, listDirs, dispose } = await setup();
  try {
    await service.write("app/a.ts", "a");
    const before = await listDirs();
    expect(await rejectionOf(service.move("app", "app/inner/deeper"))).toBeInstanceOf(MoveIntoItselfError);
    expect(await rejectionOf(service.move("app", "app"))).toBeInstanceOf(MoveIntoItselfError);
    expect(await listDirs()).toEqual(before);
  } finally {
    await dispose();
  }
});

test("moving something that does not exist is refused before any directory is made", async () => {
  const { service, listDirs, dispose } = await setup();
  try {
    const before = await listDirs();
    expect(String(await rejectionOf(service.move("ghost.txt", "new/place/ghost.txt")))).toContain(
      "does not exist",
    );
    expect(await listDirs()).toEqual(before);
  } finally {
    await dispose();
  }
});

test("watcher events become project paths, and churn in node_modules and .git is ignored", async () => {
  const { service, emit, next, dispose } = await setup();
  try {
    const change = next();
    emit("node_modules/dep/index.js", ".git/index");
    emit("src/from-shell.ts", "node_modules");
    expect(await change).toEqual({
      paths: ["src/from-shell.ts", "node_modules"],
      reset: false,
      moves: [],
      removed: [],
    });
    expect(service.revision.getSnapshot()).toBeGreaterThan(0);
  } finally {
    await dispose();
  }
});

test("edit subscribers hear what was changed through the service, and never what the watcher saw", async () => {
  const { service, emit, next, dispose } = await setup();
  try {
    const edits: (readonly string[])[] = [];
    const stop = service.subscribeEdits((paths) => edits.push(paths));

    await service.write("src/a.ts", "a");
    await service.move("src/a.ts", "src/b.ts");
    await service.remove("src/b.ts");
    expect(edits).toEqual([["src/a.ts"], ["src/a.ts", "src/b.ts"], ["src/b.ts"]]);

    // A program writes a file: everyone who watches the project hears it, edit subscribers do not.
    const seen = next();
    emit("generated.html", "src/from-shell.ts");
    expect((await seen).paths).toContain("generated.html");
    expect(edits).toHaveLength(3);

    // A change that was refused is not an edit.
    await service.write("kept.txt", "x");
    expect(await rejectionOf(service.create("kept.txt"))).toBeInstanceOf(Error);
    expect(edits).toHaveLength(4);

    stop();
    await service.write("later.ts", "x");
    expect(edits).toHaveLength(4);
  } finally {
    await dispose();
  }
});

test("a watcher that lost events, or cannot name a change, makes subscribers list everything again", async () => {
  const { emit, next, dispose } = await setup();
  try {
    const change = next();
    emit("a.ts");
    emit(null);
    expect(await change).toEqual({ paths: [], reset: true, moves: [], removed: [] });
  } finally {
    await dispose();
  }
});

/** The files of a ZIP, by name, read from its central directory. */
function unzip(bytes: Uint8Array): Map<string, string> {
  const archive = Buffer.from(bytes);
  const files = new Map<string, string>();
  const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let offset = archive.readUInt32LE(end + 16);
  for (let index = 0; index < archive.readUInt16LE(end + 10); index += 1) {
    const method = archive.readUInt16LE(offset + 10);
    const compressed = archive.readUInt32LE(offset + 20);
    const nameLength = archive.readUInt16LE(offset + 28);
    const trailer = archive.readUInt16LE(offset + 30) + archive.readUInt16LE(offset + 32);
    const local = archive.readUInt32LE(offset + 42);
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const data = archive.subarray(start, start + compressed);
    const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    files.set(name, (method === 8 ? inflateRawSync(data) : data).toString("utf8"));
    offset += 46 + nameLength + trailer;
  }
  return files;
}

test("the ZIP holds the project's files and nothing from node_modules or .git", async () => {
  const { service, dispose } = await setup();
  try {
    await service.writeMany({
      "package.json": '{"name":"x"}',
      "src/main.ts": "export const answer = 42;\n".repeat(20),
      "node_modules/dep/index.js": "dep",
      ".git/HEAD": "ref",
    });
    const archive = await (await service.exportZip()).blob.arrayBuffer();
    const files = unzip(new Uint8Array(archive));
    expect(Array.from(files.keys())).toEqual(["package.json", "src/main.ts"]);
    expect(files.get("package.json")).toBe('{"name":"x"}');
    expect(files.get("src/main.ts")).toBe("export const answer = 42;\n".repeat(20));
  } finally {
    await dispose();
  }
});

test("a backslash file name is left out of the ZIP and reported instead of failing the export", async () => {
  const { service, dispose } = await setup();
  try {
    await service.writeMany({ "package.json": "{}", "notes\\draft.txt": "x", "src/a\\b.ts": "y" });
    const { blob, skipped } = await service.exportZip();
    expect(skipped.toSorted()).toEqual(["notes\\draft.txt", "src/a\\b.ts"]);
    const files = unzip(new Uint8Array(await blob.arrayBuffer()));
    expect(Array.from(files.keys())).toEqual(["package.json"]);
  } finally {
    await dispose();
  }
});

test("a create that loses a race is refused once and does not fail the next save", async () => {
  // The name looks free when the service checks, and is taken when it creates.
  const { service, text, writeRaw, commit, dispose } = await setup((project) =>
    decorateProject(project, (root) =>
      decorateRoot(root, {
        async stat(path, options) {
          if (path === "race.txt") throw new VfsErrnoError(Errno.ENOENT);
          return root.stat(path, options);
        },
      }),
    ),
  );
  try {
    await writeRaw("/workspace/race.txt", "theirs");
    expect(await rejectionOf(service.create("race.txt"))).toBeInstanceOf(DestinationExistsError);
    expect(await text("/workspace/race.txt")).toBe("theirs");
    await service.write("next.txt", "fine");
    await commit();
    expect(await service.saved()).toBeUndefined();
    expect(service.saveState.getSnapshot()).toBe("saved");
  } finally {
    await dispose();
  }
});

test("writing, creating and uploading below folders that do not exist yet makes the folders", async () => {
  const { service, text, dispose } = await setup();
  try {
    await service.write("a/b/c.txt", "written");
    await service.writeMany({ "d/e/f.txt": "many" });
    await service.create("g/h/i.txt", "created");
    await service.upload([{ path: "j/k/l.txt", data: new Blob(["uploaded"]) }], "m/n");
    expect(await text("/workspace/a/b/c.txt")).toBe("written");
    expect(await text("/workspace/d/e/f.txt")).toBe("many");
    expect(await text("/workspace/g/h/i.txt")).toBe("created");
    expect(await text("/workspace/m/n/j/k/l.txt")).toBe("uploaded");
  } finally {
    await dispose();
  }
});
