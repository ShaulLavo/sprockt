import { expect, test } from "bun:test";
import { inflateRawSync } from "node:zlib";
import { ProjectPathError } from "../workspace/paths";
import { createProjectFiles, type ProjectFilesystem } from "./project-files";
import { DestinationExistsError, FolderGoneError, MoveIntoItselfError } from "./errors";
import type { FileChange } from "./service";
import { createWaffleTestFilesystem } from "./waffle-test-fs";

/** The service on real Waffle `MemoryBackend`, plus a way to feed watcher events. */
function setup() {
  const waffle = createWaffleTestFilesystem();
  const watcher = { emit: (_names: readonly (string | null)[]) => {} };
  const service = createProjectFiles(waffle.filesystem, ({ onUpdate }) => {
    watcher.emit = (names) => {
      if (names.includes(null)) {
        onUpdate("resync");
        return;
      }
      onUpdate(names.map((name, index) => ({ type: "change" as const, id: BigInt(index), name })));
    };
    return () => {};
  });
  const next = () => new Promise<FileChange>((resolve) => service.subscribe(resolve));
  const listDirs = (root = "/workspace"): string[] => {
    const dirs: string[] = [];
    const visit = (path: string) => {
      const entry = waffle.mem.lookup(path, false);
      if (!entry || entry.kind !== "dir") return;
      dirs.push(path);
      for (const [name, child] of entry.children) {
        if (child.kind === "dir") visit(`${path}/${name}`);
      }
    };
    visit(root);
    return dirs.toSorted();
  };
  return {
    ...waffle,
    service,
    listDirs,
    emit: (...names: (string | null)[]) => watcher.emit(names),
    next,
  };
}

test("a directory lists folders first, including empty ones, and hides Sprockt's own directory", async () => {
  const { service, dispose } = setup();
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
    service.dispose();
    dispose();
  }
});

test("listing something that is missing, or is a file, gives undefined; a path outside the project is refused", async () => {
  const { service, dispose } = setup();
  try {
    await service.write("a.txt", "a");
    expect(await service.readdir("nope")).toBeUndefined();
    expect(await service.readdir("a.txt")).toBeUndefined();
    await expect(service.readdir("../etc")).rejects.toBeInstanceOf(ProjectPathError);
  } finally {
    service.dispose();
    dispose();
  }
});

test("node_modules and .git are listed as folders but stay out of the flat file list", async () => {
  const { service, dispose } = setup();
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
    service.dispose();
    dispose();
  }
});

test("an upload writes files and folders under the directory, replacing files that exist", async () => {
  const { service, text, dispose } = setup();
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
    expect(text("/workspace/docs/a.txt")).toBe("new");
    expect(text("/workspace/docs/pics/logo.svg")).toBe("<svg/>");
    expect((await service.readdir("docs/empty-folder"))?.length).toBe(0);
  } finally {
    service.dispose();
    dispose();
  }
});

test("an upload leaves out unsafe paths and anything inside node_modules or .git", async () => {
  const { service, allFiles, dispose } = setup();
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
    expect(allFiles()).toEqual(["/workspace/ok.txt"]);
  } finally {
    service.dispose();
    dispose();
  }
});

test("an upload into a directory outside the project is refused and writes nothing", async () => {
  const { service, fileCount, dispose } = setup();
  try {
    await expect(
      service.upload([{ path: "a.txt", data: new Blob(["x"]) }], "../outside"),
    ).rejects.toBeInstanceOf(ProjectPathError);
    expect(fileCount()).toBe(0);
  } finally {
    service.dispose();
    dispose();
  }
});

test("subscribers hear which paths changed, once per burst, and moves say where files went", async () => {
  const { service, next, dispose } = setup();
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
    service.dispose();
    dispose();
  }
});

test("moving a folder reports the folder and every file inside it, at any depth", async () => {
  const { service, next, dispose } = setup();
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
    service.dispose();
    dispose();
  }
});

test("deleting a folder reports the folder and every file that was inside it", async () => {
  const { service, next, dispose } = setup();
  try {
    await service.writeMany({ "app/a.ts": "a", "app/deep/b.ts": "b", "keep.txt": "k" });
    const removed = next();
    await service.remove("app");
    expect((await removed).removed.toSorted()).toEqual(["app", "app/a.ts", "app/deep/b.ts"]);
  } finally {
    service.dispose();
    dispose();
  }
});

test("create never replaces: a name taken by a file or a folder is refused and its bytes are kept", async () => {
  const { service, text, dispose } = setup();
  try {
    await service.write("a.txt", "precious");
    await service.mkdir("dir");
    await expect(service.create("a.txt")).rejects.toBeInstanceOf(DestinationExistsError);
    await expect(service.create("dir")).rejects.toBeInstanceOf(DestinationExistsError);
    expect(text("/workspace/a.txt")).toBe("precious");
    await service.create("new/b.txt", "fresh");
    expect(text("/workspace/new/b.txt")).toBe("fresh");
  } finally {
    service.dispose();
    dispose();
  }
});

test("a move onto an existing name is refused and both sides are untouched", async () => {
  const { service, text, dispose } = setup();
  try {
    await service.writeMany({ "from.txt": "source", "to.txt": "target", "dir/x.txt": "x" });
    await expect(service.move("from.txt", "to.txt")).rejects.toBeInstanceOf(DestinationExistsError);
    await expect(service.move("from.txt", "dir")).rejects.toBeInstanceOf(DestinationExistsError);
    expect(text("/workspace/from.txt")).toBe("source");
    expect(text("/workspace/to.txt")).toBe("target");
  } finally {
    service.dispose();
    dispose();
  }
});

test("a folder cannot move into itself, and the refusal creates no directories", async () => {
  const { service, listDirs, dispose } = setup();
  try {
    await service.write("app/a.ts", "a");
    const before = listDirs();
    await expect(service.move("app", "app/inner/deeper")).rejects.toBeInstanceOf(MoveIntoItselfError);
    await expect(service.move("app", "app")).rejects.toBeInstanceOf(MoveIntoItselfError);
    expect(listDirs()).toEqual(before);
  } finally {
    service.dispose();
    dispose();
  }
});

test("moving something that does not exist is refused before any directory is made", async () => {
  const { service, listDirs, dispose } = setup();
  try {
    const before = listDirs();
    await expect(service.move("ghost.txt", "new/place/ghost.txt")).rejects.toThrow("does not exist");
    expect(listDirs()).toEqual(before);
  } finally {
    service.dispose();
    dispose();
  }
});

test("watcher events become project paths, and churn in node_modules and .git is ignored", async () => {
  const { service, emit, next, dispose } = setup();
  try {
    const change = next();
    emit("workspace/node_modules/dep/index.js", "workspace/.git/index", "bin/bun");
    emit("workspace/src/from-shell.ts", "workspace/node_modules");
    expect(await change).toEqual({
      paths: ["src/from-shell.ts", "node_modules"],
      reset: false,
      moves: [],
      removed: [],
    });
    expect(service.revision.getSnapshot()).toBeGreaterThan(0);
  } finally {
    service.dispose();
    dispose();
  }
});

test("edit subscribers hear what was changed through the service, and never what the watcher saw", async () => {
  const { service, emit, next, dispose } = setup();
  try {
    const edits: (readonly string[])[] = [];
    const stop = service.subscribeEdits((paths) => edits.push(paths));

    await service.write("src/a.ts", "a");
    await service.move("src/a.ts", "src/b.ts");
    await service.remove("src/b.ts");
    expect(edits).toEqual([["src/a.ts"], ["src/a.ts", "src/b.ts"], ["src/b.ts"]]);

    // A program writes a file: everyone who watches the project hears it, edit subscribers do not.
    const seen = next();
    emit("workspace/generated.html", "workspace/src/from-shell.ts");
    expect((await seen).paths).toContain("generated.html");
    expect(edits).toHaveLength(3);

    // A change that was refused is not an edit.
    await service.write("kept.txt", "x");
    await expect(service.create("kept.txt")).rejects.toThrow();
    expect(edits).toHaveLength(4);

    stop();
    await service.write("later.ts", "x");
    expect(edits).toHaveLength(4);
  } finally {
    service.dispose();
    dispose();
  }
});

test("a watcher that lost events, or cannot name a change, makes subscribers list everything again", async () => {
  const { service, emit, next, dispose } = setup();
  try {
    const change = next();
    emit("workspace/a.ts");
    emit(null);
    expect(await change).toEqual({ paths: [], reset: true, moves: [], removed: [] });
  } finally {
    service.dispose();
    dispose();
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
  const { service, dispose } = setup();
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
    service.dispose();
    dispose();
  }
});

test("a directory replaced while it is listed fails closed instead of listing the replacement", async () => {
  const waffle = createWaffleTestFilesystem();
  const raw = await waffle.filesystem.bindRoot("/workspace");
  await raw.mkdirp("a");
  await raw.writeFile("a/original.txt", "x");
  let swap = false;
  const filesystem: ProjectFilesystem = {
    ...waffle.filesystem,
    async lookup(path) {
      if (swap) {
        swap = false;
        await raw.move("a", "a-old");
        await raw.mkdirp("a");
        await raw.writeFile("a/replacement.txt", "y");
      }
      return waffle.filesystem.lookup(path);
    },
  };
  const service = createProjectFiles(filesystem, () => () => {});
  try {
    expect((await service.readdir("a"))?.map((entry) => entry.name)).toEqual(["original.txt"]);
    swap = true;
    await expect(service.readdir("a")).rejects.toBeInstanceOf(FolderGoneError);
    expect((await service.readdir("a"))?.map((entry) => entry.name)).toEqual(["replacement.txt"]);
  } finally {
    service.dispose();
    waffle.dispose();
  }
});

test("a backslash file name is left out of the ZIP and reported instead of failing the export", async () => {
  const { service, dispose } = setup();
  try {
    await service.writeMany({ "package.json": "{}", "notes\\draft.txt": "kept in the VFS" });
    const { blob, skipped } = await service.exportZip();
    expect(skipped).toEqual(["notes\\draft.txt"]);
    const files = unzip(new Uint8Array(await blob.arrayBuffer()));
    expect(Array.from(files.keys())).toEqual(["package.json"]);
  } finally {
    service.dispose();
    dispose();
  }
});

/**
 * A filesystem whose flush behaves like Waffle's: the first failed change is kept in one slot and
 * thrown again, once, by the next flush. `race` names a path that appears right before exclusive write.
 */
function flakyFilesystem(race?: string) {
  const waffle = createWaffleTestFilesystem();
  const slot: { error?: Error } = {};
  const filesystem: ProjectFilesystem = {
    ...waffle.filesystem,
    async bindRoot(rootPath) {
      const rooted = await waffle.filesystem.bindRoot(rootPath);
      return {
        ...rooted,
        async stat(path, options) {
          if (path === race) return undefined;
          return rooted.stat(path, options);
        },
        async writeFile(path, content, options) {
          try {
            if (path === "bad.txt") throw new Error("disk exploded");
            return await rooted.writeFile(path, content, options);
          } catch (error) {
            slot.error ??= error as Error;
            throw error;
          }
        },
      };
    },
    async flush() {
      const error = slot.error;
      slot.error = undefined;
      if (error) throw error;
    },
  };
  const service = createProjectFiles(filesystem, () => () => {});
  return { service, waffle, filesystem };
}

test("a create that loses a race is answered once and does not fail the next save", async () => {
  const { service, waffle } = flakyFilesystem("race.txt");
  try {
    waffle.writeRaw("/workspace/race.txt", "theirs");
    await expect(service.create("race.txt")).rejects.toBeInstanceOf(DestinationExistsError);
    expect(waffle.text("/workspace/race.txt")).toBe("theirs");
    await service.write("next.txt", "fine");
    await service.saved();
    expect(service.saveState.getSnapshot()).toBe("saved");
  } finally {
    service.dispose();
    waffle.dispose();
  }
});

test("a failed write nobody here made is not hidden by a refused create: the save state says failed", async () => {
  const { service, waffle, filesystem } = flakyFilesystem("race.txt");
  try {
    waffle.writeRaw("/workspace/race.txt", "theirs");
    const rooted = await filesystem.bindRoot("/workspace");
    await expect(rooted.writeFile("bad.txt", "x")).rejects.toThrow("disk exploded");
    await expect(service.create("race.txt")).rejects.toBeInstanceOf(DestinationExistsError);
    await service.write("next.txt", "x").catch(() => {});
    await expect(service.saved()).rejects.toThrow("disk exploded");
    expect(service.saveState.getSnapshot()).toBe("failed");
  } finally {
    service.dispose();
    waffle.dispose();
  }
});

test("writing, creating and uploading below folders that do not exist yet makes the folders", async () => {
  const { service, text, dispose } = setup();
  try {
    await service.write("a/b/c.txt", "written");
    await service.writeMany({ "d/e/f.txt": "many" });
    await service.create("g/h/i.txt", "created");
    await service.upload([{ path: "j/k/l.txt", data: new Blob(["uploaded"]) }], "m/n");
    expect(text("/workspace/a/b/c.txt")).toBe("written");
    expect(text("/workspace/d/e/f.txt")).toBe("many");
    expect(text("/workspace/g/h/i.txt")).toBe("created");
    expect(text("/workspace/m/n/j/k/l.txt")).toBe("uploaded");
  } finally {
    service.dispose();
    dispose();
  }
});
