import { describe, expect, test } from "bun:test";
import type { RootedFilesystem } from "@waffle-os/runtime";
import { isProjectPath } from "../workspace/paths";
import { createProjectPathIndex, createRootedPathCrawler, walkFiles } from "./path-index";
import { createProjectFiles, type ProjectWatchCallbacks } from "./project-files";
import { createTestProject, decorateRoot, rejectionOf } from "./test-project";

/** The project root, with every directory it is asked to list recorded. */
function recordingListings(
  root: RootedFilesystem,
  listed: string[],
  before?: (path: string) => Promise<void>,
) {
  return decorateRoot(root, {
    readdir(path, options) {
      const name = typeof path === "string" ? path : new TextDecoder().decode(path);
      listed.push(name);
      const pages = async function* () {
        await before?.(name);
        yield* root.readdir(path, options);
      };
      return pages();
    },
  });
}

describe("walkFiles over the rooted project", () => {
  test("prunes node_modules and .git without listing them, skips symlinks, and keeps hidden and backslash names", async () => {
    const project = await createTestProject({
      files: {
        "/outside/secret.txt": "secret",
        "/workspace/README.md": "hi",
        "/workspace/.env": "PORT=3000",
        "/workspace/src/index.ts": "export {};",
        "/workspace/src/nested/util.ts": "export {};",
        "/workspace/src/a\\b.ts": "backslash filename",
        "/workspace/node_modules/pkg/index.js": "ignored",
        "/workspace/.git/HEAD": "ref: refs/heads/main",
      },
      links: {
        "/workspace/alias": "../outside",
        "/workspace/abs": "/outside",
        "/workspace/file-link.ts": "README.md",
      },
    });
    try {
      const listed: string[] = [];
      const root = recordingListings(await project.bindProject().current(), listed);
      const paths = await walkFiles(root, "", { prune: true });
      expect(paths).toEqual([".env", "README.md", "src/a\\b.ts", "src/index.ts", "src/nested/util.ts"]);
      expect(listed.toSorted()).toEqual([".", "src", "src/nested"]);
    } finally {
      await project.dispose();
    }
  });

  test("a folder replaced by a link that leaves the project while the walk runs is not followed", async () => {
    const files: Record<string, string> = {
      "/outside/secret.txt": "top secret",
      "/workspace/b/deep/inside.ts": "inside",
    };
    for (let index = 0; index < 140; index += 1) {
      files[`/workspace/a/f-${String(index).padStart(3, "0")}.ts`] = "ok";
    }
    const project = await createTestProject({ files });
    try {
      const listed: string[] = [];
      let swapped = false;
      // Listed as a folder by its parent, then swapped for a link just before it is listed itself.
      const root = recordingListings(await project.bindProject().current(), listed, async (path) => {
        if (path !== "b" || swapped) return;
        swapped = true;
        await project.removeRaw("/workspace/b");
        await project.addSymlink("/workspace/b", "/outside");
      });
      const paths = await walkFiles(root, "", { prune: true });
      expect(swapped).toBe(true);
      expect(paths.some((path) => path.includes("secret"))).toBe(false);
      expect(paths.some((path) => path.startsWith("b/"))).toBe(false);
      expect(paths).toHaveLength(140);
    } finally {
      await project.dispose();
    }
  });

  test("deep folders and files nobody may read are listed by name", async () => {
    const deep = Array.from({ length: 130 }, (_, index) => `d${index}`).join("/");
    const project = await createTestProject({
      files: {
        "/workspace/root.ts": "root",
        [`/workspace/${deep}/leaf.ts`]: "deep",
        "/workspace/write-only.ts": "secret",
      },
    });
    const binding = project.bindProject();
    const files = createProjectFiles(
      binding,
      () => () => {},
      createRootedPathCrawler(() => binding.current()),
    );
    try {
      await project.host.chmod("workspace/write-only.ts", 0o200);
      expect(await files.list()).toEqual([`${deep}/leaf.ts`, "root.ts", "write-only.ts"]);
    } finally {
      files.dispose();
      await project.dispose();
    }
  });

  test("a crawl that failed to bind the root is retried by the next one, and a disposed crawler refuses", async () => {
    const project = await createTestProject({ files: { "/workspace/ok.ts": "ok" } });
    let binds = 0;
    const crawler = createRootedPathCrawler(async () => {
      binds += 1;
      if (binds === 1) throw new Error("revoked");
      return project.bindProject().current();
    });
    try {
      expect(String(await rejectionOf(crawler.crawl()))).toContain("revoked");
      expect(await crawler.crawl()).toEqual(["ok.ts"]);
      expect(binds).toBe(2);
      crawler.dispose();
      expect(String(await rejectionOf(crawler.crawl()))).toContain("disposed");
      expect(binds).toBe(2);
    } finally {
      await project.dispose();
    }
  });

  test("isProjectPath keeps backslash filenames and rejects traversal segments", () => {
    expect(isProjectPath("src/a\\b.ts")).toBe(true);
    expect(isProjectPath("")).toBe(false);
    expect(isProjectPath("/abs")).toBe(false);
    expect(isProjectPath("a/../b")).toBe(false);
    expect(isProjectPath("a/./b")).toBe(false);
    expect(isProjectPath("a\0b")).toBe(false);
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
    index.noteWatchEvents([{ type: "change", name: "src/b.ts" }]);
    index.noteWatchEvents([{ type: "rename", name: "node_modules/pkg/index.js" }]);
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
    index.noteWatchEvents([{ type: "change", name: "src/new.ts" }]);
    expect(index.revision.getSnapshot()).toBe(revAfterOpen + 2);
    expect(await index.list()).toEqual(["a.ts", "src/b.ts", "src/new.ts"]);
    expect(crawls).toBe(3);

    // External rename on an existing path invalidates.
    current = ["a.ts", "src/new.ts"];
    index.noteWatchEvents([{ type: "rename", name: "src/b.ts" }]);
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

    expect(String(await rejectionOf(abortedCall))).toContain("cancelled");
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

    expect(String(await rejectionOf(index.list()))).toContain("transient failure");
    expect(await index.list()).toEqual(["recovered.ts"]);
    expect(await index.list()).toEqual(["recovered.ts"]);
    expect(attempt).toBe(2);
  });

  test("createProjectFiles shares the pruned path index across content edits, structural mutations, and watch drops", async () => {
    const project = await createTestProject({
      files: {
        "/workspace/src/app.ts": "v1",
        "/workspace/node_modules/pkg/index.js": "ignored",
      },
    });
    const binding = project.bindProject();
    const crawler = createRootedPathCrawler(() => binding.current());
    let crawls = 0;
    let callbacks: ProjectWatchCallbacks | undefined;
    const service = createProjectFiles(
      binding,
      (cb) => {
        callbacks = cb;
        return () => {};
      },
      {
        crawl() {
          crawls += 1;
          return crawler.crawl();
        },
        dispose: () => crawler.dispose(),
      },
    );
    try {
      callbacks?.onStateChange?.(true);
      callbacks?.onUpdate("resync");
      const first = await service.list();
      expect(first).toEqual(["src/app.ts"]);
      const afterWarm = crawls;
      const revWarm = service.pathRevision.getSnapshot();

      // A content edit of an indexed file neither bumps pathRevision nor recrawls.
      await service.write("src/app.ts", "v2");
      expect(service.pathRevision.getSnapshot()).toBe(revWarm);
      expect(await service.list()).toBe(first);
      expect(crawls).toBe(afterWarm);

      // A structural create bumps pathRevision and recrawls on the next list().
      await service.create("src/extra.ts", "hello");
      expect(service.pathRevision.getSnapshot()).toBeGreaterThan(revWarm);
      expect(await service.list()).toEqual(["src/app.ts", "src/extra.ts"]);
      expect(crawls).toBe(afterWarm + 1);

      // A watch drop bumps pathRevision and clears the cache, so outside changes show at once.
      const revBeforeDrop = service.pathRevision.getSnapshot();
      callbacks?.onStateChange?.(false);
      expect(service.pathRevision.getSnapshot()).toBe(revBeforeDrop + 1);
      await project.writeRaw("/workspace/src/from-shell.ts", "shell");
      expect(await service.list()).toEqual(["src/app.ts", "src/extra.ts", "src/from-shell.ts"]);
    } finally {
      service.dispose();
      await project.dispose();
    }
  });
});
