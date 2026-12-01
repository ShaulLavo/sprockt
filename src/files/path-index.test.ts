import { describe, expect, test } from "bun:test";
import { MemFS } from "waffle/fs/memory";
import { crawlPrunedProjectPaths, createProjectPathIndex, type PathIndexFilesystem } from "./path-index";
import {
  createProjectFiles,
  type LookedUpEntry,
  type ProjectFilesystem,
  type ProjectWatchCallbacks,
} from "./project-files";

function makeFakeLookup(tree: Readonly<Record<string, LookedUpEntry>>) {
  const lookedUp: string[] = [];
  const filesystem: PathIndexFilesystem = {
    async lookup(path) {
      lookedUp.push(path);
      return tree[path];
    },
  };
  return { filesystem, lookedUp };
}

describe("crawlPrunedProjectPaths", () => {
  test("prunes node_modules and .git before descending and skips symlinks and sockets", async () => {
    const { filesystem, lookedUp } = makeFakeLookup({
      "/workspace": {
        kind: "dir",
        children: new Map([
          ["src", { kind: "dir" }],
          ["node_modules", { kind: "dir" }],
          [".git", { kind: "dir" }],
          ["alias", { kind: "symlink" }],
          ["ipc.sock", { kind: "socket" }],
          ["README.md", { kind: "file" }],
        ]),
      },
      "/workspace/src": {
        kind: "dir",
        children: new Map([
          ["index.ts", { kind: "file" }],
          ["nested", { kind: "dir" }],
        ]),
      },
      "/workspace/src/nested": {
        kind: "dir",
        children: new Map([["util.ts", { kind: "file" }]]),
      },
      "/workspace/node_modules": {
        kind: "dir",
        children: new Map([["pkg", { kind: "dir" }]]),
      },
      "/workspace/.git": {
        kind: "dir",
        children: new Map([["HEAD", { kind: "file" }]]),
      },
    });

    const paths = await crawlPrunedProjectPaths(filesystem);
    expect(paths).toEqual(["README.md", "src/index.ts", "src/nested/util.ts"]);
    expect(lookedUp).not.toContain("/workspace/node_modules");
    expect(lookedUp).not.toContain("/workspace/.git");
    expect(lookedUp).not.toContain("/workspace/alias");
  });
});

describe("createProjectPathIndex", () => {
  test("caches while watchActive is true and skips recrawling on content-only edits of indexed files", async () => {
    let crawls = 0;
    let current = ["a.ts", "src/b.ts"];
    const index = createProjectPathIndex(async () => {
      crawls += 1;
      return current;
    });

    index.setWatchActive(true);
    const revAfterOpen = index.revision.getSnapshot();

    expect(await index.list()).toEqual(["a.ts", "src/b.ts"]);
    expect(await index.list()).toEqual(["a.ts", "src/b.ts"]);
    expect(crawls).toBe(1);

    // Local content edit and external change event on indexed file do not invalidate.
    index.noteLocalMutation("content", ["a.ts"]);
    index.noteWatchEvents([{ type: "change", id: 1n, name: "workspace/src/b.ts" }]);
    index.noteWatchEvents([{ type: "rename", id: 2n, name: "workspace/node_modules/pkg/index.js" }]);
    expect(index.revision.getSnapshot()).toBe(revAfterOpen);
    expect(await index.list()).toEqual(["a.ts", "src/b.ts"]);
    expect(crawls).toBe(1);

    // External change on an unindexed non-heavy path (e.g. under a collapsed folder) invalidates.
    current = ["a.ts", "src/b.ts", "src/new.ts"];
    index.noteWatchEvents([{ type: "change", id: 3n, name: "workspace/src/new.ts" }]);
    expect(index.revision.getSnapshot()).toBe(revAfterOpen + 1);
    expect(await index.list()).toEqual(["a.ts", "src/b.ts", "src/new.ts"]);
    expect(crawls).toBe(2);

    // External rename on an existing path invalidates.
    current = ["a.ts", "src/new.ts"];
    index.noteWatchEvents([{ type: "rename", id: 4n, name: "workspace/src/b.ts" }]);
    expect(await index.list()).toEqual(["a.ts", "src/new.ts"]);
    expect(crawls).toBe(3);
  });

  test("discards an in-flight crawl paused across watch overflow and structural change before reopen", async () => {
    const firstCrawl = Promise.withResolvers<string[]>();
    let crawls = 0;
    let disk = ["before.ts"];

    const index = createProjectPathIndex(async () => {
      crawls += 1;
      if (crawls === 1) return firstCrawl.promise;
      return Array.from(disk);
    });

    index.setWatchActive(true);
    const callerA = index.list();
    const callerB = index.list();
    expect(crawls).toBe(1);

    // Watch overflows mid-crawl and a structural change lands before the watch reopens.
    index.setWatchActive(false);
    disk = ["after-overflow.ts"];

    // The pre-overflow crawl resolves stale data — it must be discarded in favor of a fresh uncached crawl.
    firstCrawl.resolve(["before.ts"]);
    const [resA, resB] = await Promise.all([callerA, callerB]);
    expect(resA).toEqual(["after-overflow.ts"]);
    expect(resB).toEqual(["after-overflow.ts"]);
    expect(crawls).toBe(2);

    // While watchActive remains false, subsequent calls stay uncached and reflect further disk changes.
    disk = ["still-uncached.ts"];
    expect(await index.list()).toEqual(["still-uncached.ts"]);
    expect(crawls).toBe(3);

    // Once the watch reopens, the next crawl populates the cache again.
    index.setWatchActive(true);
    expect(await index.list()).toEqual(["still-uncached.ts"]);
    expect(await index.list()).toEqual(["still-uncached.ts"]);
    expect(crawls).toBe(4);
  });

  test("aborting one caller's signal cancels only that caller without breaking shared in-flight crawl", async () => {
    const gate = Promise.withResolvers<string[]>();
    let crawls = 0;
    const index = createProjectPathIndex(async () => {
      crawls += 1;
      return gate.promise;
    });
    index.setWatchActive(true);

    const controller = new AbortController();
    const abortedCall = index.list({ signal: controller.signal });
    const survivorCall = index.list();
    controller.abort(new Error("cancelled"));

    await expect(abortedCall).rejects.toThrow("cancelled");
    gate.resolve(["ok.ts"]);
    expect(await survivorCall).toEqual(["ok.ts"]);
    expect(crawls).toBe(1);
  });

  test("retries cleanly on next call after a crawl error", async () => {
    let attempt = 0;
    const index = createProjectPathIndex(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("transient failure");
      return ["recovered.ts"];
    });
    index.setWatchActive(true);

    await expect(index.list()).rejects.toThrow("transient failure");
    expect(await index.list()).toEqual(["recovered.ts"]);
    expect(await index.list()).toEqual(["recovered.ts"]);
    expect(attempt).toBe(2);
  });

  test("createProjectFiles shares the pruned path index across content edits, structural mutations, and watch drops", async () => {
    const fs = new MemFS();
    fs.mkdirp("/workspace/src");
    fs.mkdirp("/workspace/node_modules/pkg");
    fs.writeFile("/workspace/src/app.ts", "v1");
    fs.writeFile("/workspace/node_modules/pkg/index.js", "ignored");

    let lookups = 0;
    const projectFs: ProjectFilesystem = {
      mkdirp: async (path) => {
        fs.mkdirp(path);
      },
      writeFile: async (path, content) => {
        fs.writeFile(path, content);
      },
      readFile: async (path) => fs.readFile(path),
      listFiles: async (path) => fs.listFiles(path),
      remove: async (path) => fs.remove(path),
      move: async () => {},
      flush: async () => {},
      resolvePath: async (path) => {
        const entry = fs.lookup(path);
        if (!entry) return undefined;
        return { path, kind: entry.kind };
      },
      lookup: async (path) => {
        lookups += 1;
        return fs.lookup(path);
      },
    };

    let callbacks: ProjectWatchCallbacks | undefined;
    const service = createProjectFiles(projectFs, (cb) => {
      callbacks = cb;
      return () => {};
    });

    callbacks?.onStateChange?.(true);
    callbacks?.onUpdate("resync");
    expect(await service.list()).toEqual(["src/app.ts"]);
    const afterWarm = lookups;
    const revWarm = service.pathRevision.getSnapshot();

    // Content edit on indexed file does not bump pathRevision or recrawl.
    await service.write("src/app.ts", "v2");
    expect(service.pathRevision.getSnapshot()).toBe(revWarm);
    expect(await service.list()).toEqual(["src/app.ts"]);
    expect(lookups).toBe(afterWarm);

    // Structural create bumps pathRevision and recrawls on next list().
    await service.create("src/extra.ts", "hello");
    expect(service.pathRevision.getSnapshot()).toBeGreaterThan(revWarm);
    expect(await service.list()).toEqual(["src/app.ts", "src/extra.ts"]);
    expect(lookups).toBeGreaterThan(afterWarm);

    // Watch drop clears cache so external filesystem changes are observed immediately without caching.
    callbacks?.onStateChange?.(false);
    fs.writeFile("/workspace/src/from-shell.ts", "shell");
    expect(await service.list()).toEqual(["src/app.ts", "src/extra.ts", "src/from-shell.ts"]);
    service.dispose();
  });
});
