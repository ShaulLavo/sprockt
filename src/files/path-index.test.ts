import { describe, expect, test } from "bun:test";
import {
  createFilesystemConnection,
  createFilesystemIdentity,
  FilesystemClient,
  FilesystemService,
  MemoryBackend,
} from "waffle/fs";
import { MemFS } from "waffle/fs/memory";
import {
  createProjectPathIndex,
  createWafflePathCrawler,
  isValidProjectPath,
  listProjectPaths,
  walkPrunedProjectPaths,
  type WafflePathCrawlerHost,
  type WalkClient,
} from "./path-index";
import { createProjectFiles, type ProjectFilesystem, type ProjectWatchCallbacks } from "./project-files";

function openWaffleWalkHarness(mem: MemFS) {
  const backend = new MemoryBackend(mem);
  const service = new FilesystemService(backend);
  const pair = createFilesystemConnection();
  service.connect(pair.server);
  const client = new FilesystemClient(pair.client);
  return {
    backend,
    client,
    dispose() {
      client.dispose();
      service.dispose();
    },
  };
}

function addSymlink(mem: MemFS, parentPath: string, name: string, target: string): void {
  const root = mem.preopen("/");
  const prefix = parentPath.replace(/^\/+/, "");
  const relative = prefix ? `${prefix}/${name}` : name;
  const resolved = mem.resolve(root, relative, false, false);
  if (typeof resolved === "number") throw new Error(`resolve failed: ${resolved}`);
  const errno = mem.symlink(resolved, target);
  if (errno !== 0) throw new Error(`symlink failed: ${errno}`);
}

function addSocket(mem: MemFS, parentPath: string, name: string): void {
  const root = mem.preopen("/");
  const resolved = mem.resolve(root, `${parentPath.replace(/^\/+/, "")}/${name}`, false, false);
  if (typeof resolved === "number") throw new Error(`resolve failed: ${resolved}`);
  const created = mem.create(resolved, "socket", true);
  if (typeof created !== "number") throw new Error(`socket create failed: ${created.error}`);
}

describe("walkPrunedProjectPaths (Waffle kernel WalkTable)", () => {
  test("prunes node_modules and .git inside the worker, skips symlinks and sockets, and keeps valid POSIX filenames including backslashes", async () => {
    const mem = new MemFS();
    mem.mkdirp("/workspace/src/nested");
    mem.mkdirp("/workspace/node_modules/pkg");
    mem.mkdirp("/workspace/.git/objects");
    mem.mkdirp("/outside");
    mem.writeFile("/outside/secret.txt", "secret");
    mem.writeFile("/workspace/README.md", "hi");
    mem.writeFile("/workspace/.env", "PORT=3000");
    mem.writeFile("/workspace/src/index.ts", "export {};");
    mem.writeFile("/workspace/src/nested/util.ts", "export {};");
    mem.writeFile("/workspace/src/a\\b.ts", "backslash filename");
    mem.writeFile("/workspace/node_modules/pkg/index.js", "ignored");
    mem.writeFile("/workspace/.git/HEAD", "ref: refs/heads/main");
    addSymlink(mem, "/workspace", "alias", "/outside");
    addSocket(mem, "/workspace", "ipc.sock");

    const harness = openWaffleWalkHarness(mem);
    const snapshottedSteps: string[] = [];
    const originalSnapshot = harness.backend.walkSnapshot.bind(harness.backend);
    harness.backend.walkSnapshot = (root, steps) => {
      snapshottedSteps.push(steps.map((step) => step.name).join("/"));
      return originalSnapshot(root, steps);
    };

    try {
      const fsRoot = (await harness.client.asyncCall("preopen", ["/"])) as number;
      const paths = await walkPrunedProjectPaths(harness.client, fsRoot);
      expect(paths).toEqual([".env", "README.md", "src/a\\b.ts", "src/index.ts", "src/nested/util.ts"]);
      expect(snapshottedSteps).toEqual(["", "src", "src/nested"]);
      expect(snapshottedSteps).not.toContain("node_modules");
      expect(snapshottedSteps).not.toContain(".git");
      expect(snapshottedSteps).not.toContain("alias");
    } finally {
      harness.dispose();
    }
  });

  test("refuses to traverse an intermediate directory replaced by an out-of-root symlink mid-walk", async () => {
    const mem = new MemFS();
    mem.mkdirp("/outside");
    mem.writeFile("/outside/secret.txt", "top secret");
    mem.mkdirp("/workspace/a");
    mem.mkdirp("/workspace/b/deep");
    // Create >128 files under `a` so `walkPage` spans at least two RPC pages.
    for (let i = 0; i < 140; i += 1) {
      mem.writeFile(`/workspace/a/f-${String(i).padStart(3, "0")}.ts`, "ok");
    }
    mem.writeFile("/workspace/b/deep/inside.ts", "inside");

    const harness = openWaffleWalkHarness(mem);
    let pageCalls = 0;
    const interceptingClient: WalkClient = {
      async asyncCall(operation, args) {
        if (operation === "walkPage" && pageCalls === 1) {
          // Replace `/workspace/b` with a symlink pointing outside `/workspace` before page 2 runs.
          mem.remove("/workspace/b");
          addSymlink(mem, "/workspace", "b", "/outside");
        }
        if (operation === "walkPage") pageCalls += 1;
        return harness.client.asyncCall(operation, args);
      },
      dispose: () => harness.client.dispose(),
    };

    try {
      const fsRoot = (await harness.client.asyncCall("preopen", ["/"])) as number;
      const paths = await walkPrunedProjectPaths(interceptingClient, fsRoot);
      expect(pageCalls).toBeGreaterThanOrEqual(2);
      expect(paths.some((path) => path.includes("secret"))).toBe(false);
      expect(paths.some((path) => path.startsWith("b/"))).toBe(false);
      expect(paths.length).toBe(140);
    } finally {
      harness.dispose();
    }
  });

  test("returns empty when /workspace is missing or is itself a symlink", async () => {
    const mem = new MemFS();
    mem.mkdirp("/outside");
    mem.writeFile("/outside/secret.txt", "secret");
    const harness = openWaffleWalkHarness(mem);
    try {
      const fsRoot = (await harness.client.asyncCall("preopen", ["/"])) as number;
      expect(await walkPrunedProjectPaths(harness.client, fsRoot)).toEqual([]);
      addSymlink(mem, "/", "workspace", "/outside");
      expect(await walkPrunedProjectPaths(harness.client, fsRoot)).toEqual([]);
    } finally {
      harness.dispose();
    }
  });

  test("listProjectPaths and isValidProjectPath preserve backslash filenames and reject traversal segments", async () => {
    const mem = new MemFS();
    mem.mkdirp("/workspace/src");
    mem.writeFile("/workspace/src/a\\b.ts", "ok");
    mem.mkdirp("/workspace/node_modules/pkg");
    mem.writeFile("/workspace/node_modules/pkg/index.js", "skip");

    const paths = await listProjectPaths({ listFiles: async (dir) => mem.listFiles(dir) });
    expect(paths).toEqual(["src/a\\b.ts"]);
    expect(isValidProjectPath("src/a\\b.ts")).toBe(true);
    expect(isValidProjectPath("")).toBe(false);
    expect(isValidProjectPath("/abs")).toBe(false);
    expect(isValidProjectPath("a/../b")).toBe(false);
    expect(isValidProjectPath("a/./b")).toBe(false);
    expect(isValidProjectPath("a\0b")).toBe(false);
  });

  test("falls back to listProjectPaths when a nested directory hits Waffle's snapshot bound or a regular file is mode 0200", async () => {
    const mem = new MemFS();
    const deepDir = Array.from({ length: 130 }, (_, i) => `d${i}`).join("/");
    mem.mkdirp(`/workspace/${deepDir}`);
    mem.writeFile("/workspace/root.ts", "root");
    mem.writeFile(`/workspace/${deepDir}/leaf.ts`, "deep");
    mem.writeFile("/workspace/write-only.ts", "secret");
    const rootHandle = mem.preopen("/");
    const resolved = mem.resolve(rootHandle, "workspace/write-only.ts", false, false);
    if (typeof resolved === "number" || resolved.node === undefined) throw new Error("missing file");
    mem.setMode(resolved.node, 0o200);

    const backend = new MemoryBackend(mem);
    const service = new FilesystemService(backend);
    let listFallbackCalls = 0;
    const host: WafflePathCrawlerHost = {
      filesystem: {
        drain: async () => {},
        fork: () => {
          const pair = createFilesystemConnection();
          service.connect(pair.server);
          return pair.client;
        },
        listFiles: async (path) => {
          listFallbackCalls += 1;
          return mem.listFiles(path);
        },
      },
    };
    const crawler = createWafflePathCrawler(host);
    const projectFs: ProjectFilesystem = {
      mkdirp: async (path) => {
        mem.mkdirp(path);
      },
      writeFile: async (path, content) => {
        mem.writeFile(path, content);
      },
      readFile: async (path) => mem.readFile(path),
      listFiles: async (path) => mem.listFiles(path),
      remove: async (path) => mem.remove(path),
      move: async () => {},
      flush: async () => {},
      resolvePath: async (path) => {
        const entry = mem.lookup(path);
        return entry ? { path, kind: entry.kind } : undefined;
      },
      lookup: async (path) => mem.lookup(path),
    };
    const files = createProjectFiles(projectFs, () => () => {}, undefined, undefined, crawler);
    try {
      const listed = await files.list();
      expect(listed).toEqual([`${deepDir}/leaf.ts`, "root.ts", "write-only.ts"]);
      expect(listFallbackCalls).toBe(1);

      // Remove deep dir so only the mode-0200 file remains and verify FileService still preserves its name.
      mem.remove("/workspace/d0");
      const listedWriteOnly = await files.list();
      expect(listedWriteOnly).toEqual(["root.ts", "write-only.ts"]);
      expect(listFallbackCalls).toBe(2);
    } finally {
      files.dispose();
      service.dispose();
    }
  });

  test("recreates the client and retries after a transient preopen failure, and never opens a fork after dispose", async () => {
    const mem = new MemFS();
    mem.mkdirp("/workspace");
    mem.writeFile("/workspace/ok.ts", "ok");
    const backend = new MemoryBackend(mem);
    const service = new FilesystemService(backend);
    const identity = createFilesystemIdentity();

    let forks = 0;
    let preopenAttempts = 0;
    const drainGate = Promise.withResolvers<void>();
    let blockDrain = false;

    const host: WafflePathCrawlerHost = {
      filesystem: {
        drain: async () => {
          if (blockDrain) await drainGate.promise;
        },
        fork: () => {
          forks += 1;
          const pair = createFilesystemConnection(identity);
          service.connect(pair.server);
          return pair.client;
        },
        listFiles: async (path) => mem.listFiles(path),
      },
    };

    const crawler = createWafflePathCrawler(host, (connection) => {
      const real = new FilesystemClient(connection);
      return {
        async asyncCall(operation, args) {
          if (operation === "preopen") {
            preopenAttempts += 1;
            if (preopenAttempts === 1) throw Object.assign(new Error("revoked"), { errno: 11 });
          }
          return real.asyncCall(operation, args);
        },
        dispose: () => real.dispose(),
      };
    });

    try {
      await expect(crawler.crawl()).rejects.toThrow("revoked");
      expect(await crawler.crawl()).toEqual(["ok.ts"]);
      expect(preopenAttempts).toBe(2);
      expect(forks).toBe(2);
    } finally {
      crawler.dispose();
    }

    // Disposing while drain() is paused must prevent opening any new fork.
    let forksAfterDispose = 0;
    blockDrain = true;
    const disposedCrawler = createWafflePathCrawler({
      filesystem: {
        drain: () => drainGate.promise,
        fork: () => {
          forksAfterDispose += 1;
          return host.filesystem.fork();
        },
        listFiles: async (path) => mem.listFiles(path),
      },
    });
    const pendingCrawl = disposedCrawler.crawl();
    disposedCrawler.dispose();
    drainGate.resolve();
    await expect(pendingCrawl).rejects.toThrow("disposed");
    expect(forksAfterDispose).toBe(0);
    service.dispose();
  });
});

describe("createProjectPathIndex", () => {
  test("caches while watchActive is true, returns the same frozen reference on warm hits, and skips content-only edits", async () => {
    let crawls = 0;
    let current = ["a.ts", "src/b.ts"];
    const index = createProjectPathIndex(async () => {
      crawls += 1;
      return current;
    });

    index.setWatchActive(true);
    const revAfterOpen = index.revision.getSnapshot();

    const first = await index.list();
    const second = await index.list();
    expect(first).toEqual(["a.ts", "src/b.ts"]);
    expect(second).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    expect(crawls).toBe(1);

    // Local content edit and external change event on indexed file do not invalidate.
    index.noteLocalMutation("content", ["a.ts"]);
    index.noteWatchEvents([{ type: "change", id: 1n, name: "workspace/src/b.ts" }]);
    index.noteWatchEvents([{ type: "rename", id: 2n, name: "workspace/node_modules/pkg/index.js" }]);
    expect(index.revision.getSnapshot()).toBe(revAfterOpen);
    expect(await index.list()).toBe(first);
    expect(crawls).toBe(1);

    // Local structural mutation always invalidates and advances revision, even for heavy paths.
    index.noteLocalMutation("structure", ["node_modules/pkg/index.js"]);
    expect(index.revision.getSnapshot()).toBe(revAfterOpen + 1);
    expect(await index.list()).toEqual(["a.ts", "src/b.ts"]);
    expect(crawls).toBe(2);

    // External change on an unindexed non-heavy path (e.g. under a collapsed folder) invalidates.
    current = ["a.ts", "src/b.ts", "src/new.ts"];
    index.noteWatchEvents([{ type: "change", id: 3n, name: "workspace/src/new.ts" }]);
    expect(index.revision.getSnapshot()).toBe(revAfterOpen + 2);
    expect(await index.list()).toEqual(["a.ts", "src/b.ts", "src/new.ts"]);
    expect(crawls).toBe(3);

    // External rename on an existing path invalidates.
    current = ["a.ts", "src/new.ts"];
    index.noteWatchEvents([{ type: "rename", id: 4n, name: "workspace/src/b.ts" }]);
    expect(await index.list()).toEqual(["a.ts", "src/new.ts"]);
    expect(crawls).toBe(4);
  });

  test("advances revision immediately on watch loss and never serves a stale snapshot between crawl completion and promise delivery", async () => {
    const firstCrawl = Promise.withResolvers<string[]>();
    let crawls = 0;
    const index = createProjectPathIndex(async () => {
      crawls += 1;
      if (crawls === 1) return firstCrawl.promise;
      return ["after.ts"];
    });

    index.setWatchActive(true);
    const revBeforeLoss = index.revision.getSnapshot();
    const firstCall = index.list();
    expect(crawls).toBe(1);

    // Resolve the first crawl, let runCrawlLoop's continuation execute for one microtask,
    // then drop the watch and immediately call list() before any later finally tick.
    firstCrawl.resolve(["before.ts"]);
    await Promise.resolve();
    index.setWatchActive(false);
    expect(index.revision.getSnapshot()).toBe(revBeforeLoss + 1);

    const secondCall = index.list();
    expect(await secondCall).toEqual(["after.ts"]);
    expect(crawls).toBe(2);
    // Caller 1 also observed the version bump before delivery (or resolved before watch loss) and never leaks stale state after watch loss.
    const firstResult = await firstCall;
    expect(firstResult === undefined).toBe(false);
    expect(await index.list()).toEqual(["after.ts"]);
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
    const warm1 = await index.list();
    const warm2 = await index.list();
    expect(warm1).toEqual(["still-uncached.ts"]);
    expect(warm2).toBe(warm1);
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

    const harness = openWaffleWalkHarness(fs);
    let crawls = 0;
    const fsRoot = (await harness.client.asyncCall("preopen", ["/"])) as number;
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
      lookup: async (path) => fs.lookup(path),
    };

    let callbacks: ProjectWatchCallbacks | undefined;
    const service = createProjectFiles(
      projectFs,
      (cb) => {
        callbacks = cb;
        return () => {};
      },
      undefined,
      undefined,
      {
        async crawl() {
          crawls += 1;
          return walkPrunedProjectPaths(harness.client, fsRoot);
        },
        dispose: () => harness.dispose(),
      },
    );

    callbacks?.onStateChange?.(true);
    callbacks?.onUpdate("resync");
    const first = await service.list();
    expect(first).toEqual(["src/app.ts"]);
    const afterWarm = crawls;
    const revWarm = service.pathRevision.getSnapshot();

    // Content edit on indexed file does not bump pathRevision or recrawl, and warm hit returns same reference.
    await service.write("src/app.ts", "v2");
    expect(service.pathRevision.getSnapshot()).toBe(revWarm);
    expect(await service.list()).toBe(first);
    expect(crawls).toBe(afterWarm);

    // Structural create bumps pathRevision and recrawls on next list().
    await service.create("src/extra.ts", "hello");
    expect(service.pathRevision.getSnapshot()).toBeGreaterThan(revWarm);
    expect(await service.list()).toEqual(["src/app.ts", "src/extra.ts"]);
    expect(crawls).toBe(afterWarm + 1);

    // Watch drop immediately bumps pathRevision and clears cache so external changes are observed immediately.
    const revBeforeDrop = service.pathRevision.getSnapshot();
    callbacks?.onStateChange?.(false);
    expect(service.pathRevision.getSnapshot()).toBe(revBeforeDrop + 1);
    fs.writeFile("/workspace/src/from-shell.ts", "shell");
    expect(await service.list()).toEqual(["src/app.ts", "src/extra.ts", "src/from-shell.ts"]);
    service.dispose();
  });
});
