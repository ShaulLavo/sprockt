import { describe, expect, test } from "bun:test";
import { rejectionOf } from "../files/test-project";
import { parseRoute } from "../routing/routes";
import {
  INCOMPLETE,
  parseMeta,
  serializeMeta,
  WORKSPACE_META_PATH,
  type WorkspaceMeta,
} from "../workspace/metadata";
import { readIncomplete, retryPath, type ReadStoredMeta } from "./incomplete";
import { catalog } from "./test-catalog";
import {
  createWorkspaceWithFiles,
  NotIncompleteError,
  RetrySourceMismatchError,
  WorkspaceBusyError,
  WorkspaceMissingError,
  type NewWorkspaceDeps,
} from "./new-workspace";

const META: WorkspaceMeta = {
  name: "demo",
  template: "github",
  created: "2026-11-25T00:00:00.000Z",
  lastOpened: "2026-11-25T00:00:00.000Z",
  source: { kind: "github", owner: "acme", repo: "demo", ref: "feature/x", subdir: "apps/web" },
};

const metaOf = (files: Record<string, string>) => parseMeta(files[WORKSPACE_META_PATH]);

describe("createWorkspaceWithFiles", () => {
  test("writes the marker first and clears it last, after every file is durable", async () => {
    const store = await catalog();
    const id = await createWorkspaceWithFiles({ "a.txt": "a" }, META, store.deps);
    expect(id).toBe("ws1");
    expect(store.log).toEqual(["meta importing", "files", "sync", "meta complete", "close ws1"]);
    const files = await store.files(id);
    expect(metaOf(files)).toEqual(META);
    expect(files["a.txt"]).toBe("a");
    expect(store.isLocked(id)).toBe(false);
  });

  test("two creations at once get two workspaces", async () => {
    const store = await catalog();
    const [first, second] = await Promise.all([
      createWorkspaceWithFiles({ "one.txt": "1" }, META, store.deps),
      createWorkspaceWithFiles({ "two.txt": "2" }, META, store.deps),
    ]);
    expect(new Set([first, second]).size).toBe(2);
    expect(await store.files(first)).toMatchObject({ "one.txt": "1" });
    expect(await store.files(second)).toMatchObject({ "two.txt": "2" });
  });

  test("the metadata lives on the volume root, never inside the project", async () => {
    const store = await catalog();
    const id = await createWorkspaceWithFiles({ "a.txt": "a" }, META, store.deps);
    expect(Object.keys(await store.files(id)).toSorted()).toEqual([WORKSPACE_META_PATH, "a.txt"]);
  });

  test("a failed createNew owns nothing and leaves no workspace behind", async () => {
    const store = await catalog();
    store.faults.createNew = new Error("worker failed");
    const error = await rejectionOf(createWorkspaceWithFiles({ "a.txt": "a" }, META, store.deps));
    expect(String(error)).toContain("worker failed");
    expect(store.has("ws1")).toBe(false);
  });

  test("a failure after the marker never deletes the workspace; it keeps the incomplete marker and closes", async () => {
    const store = await catalog();
    store.faults.write = new Error("disk full");
    const error = await rejectionOf(createWorkspaceWithFiles({ "a.txt": "a" }, META, store.deps));
    expect(String(error)).toContain("disk full");
    expect(store.has("ws1")).toBe(true);
    expect(metaOf(await store.files("ws1"))?.state).toBe(INCOMPLETE);
    expect(store.isLocked("ws1")).toBe(false);
  });

  test("a cancel while writing never deletes the workspace; it keeps the incomplete marker and closes", async () => {
    const store = await catalog();
    const controller = new AbortController();
    store.hooks.beforeWrite = () => controller.abort();
    const attempt = createWorkspaceWithFiles({ "a.txt": "a", "b.txt": "b" }, META, store.deps, {
      signal: controller.signal,
    });
    expect(await rejectionOf(attempt)).toBeDefined();
    expect(store.has("ws1")).toBe(true);
    expect(metaOf(await store.files("ws1"))?.state).toBe(INCOMPLETE);
    expect(store.isLocked("ws1")).toBe(false);
  });

  test("a cancel during createNew still writes the incomplete marker before aborting and closing", async () => {
    const store = await catalog();
    const controller = new AbortController();
    const deps: NewWorkspaceDeps = {
      ...store.deps,
      async createNew(name, signal) {
        const made = await store.deps.createNew(name, signal);
        controller.abort();
        return made;
      },
    };
    expect(
      await rejectionOf(
        createWorkspaceWithFiles({ "a.txt": "a" }, META, deps, { signal: controller.signal }),
      ),
    ).toBeDefined();
    const files = await store.files("ws1");
    expect(metaOf(files)?.state).toBe(INCOMPLETE);
    expect(files["a.txt"]).toBeUndefined();
    expect(store.isLocked("ws1")).toBe(false);
  });

  test("a workspace whose marker is cleared is complete even if closing it fails", async () => {
    const store = await catalog();
    store.faults.dispose = new Error("worker gone");
    const id = await createWorkspaceWithFiles({ "a.txt": "a" }, META, store.deps);
    expect(id).toBe("ws1");
    expect(metaOf(await store.files(id))?.state).toBeUndefined();
  });
});

describe("Retry into an unfinished workspace", () => {
  const incomplete = serializeMeta({ ...META, state: INCOMPLETE });

  test("rewrites it in place when source matches, even if commit changed", async () => {
    const source = {
      kind: "github",
      owner: "acme",
      repo: "demo",
      ref: "feature/x",
      subdir: "apps/web",
    } as const;
    const store = await catalog({
      cut: {
        [WORKSPACE_META_PATH]: serializeMeta({
          ...META,
          source: { ...source, commit: "aaa" },
          state: INCOMPLETE,
        }),
        "workspace/stale.txt": "old",
        "workspace/a.txt": "half",
      },
    });
    const nextMeta: WorkspaceMeta = { ...META, source: { ...source, commit: "bbb" } };
    const id = await createWorkspaceWithFiles({ "a.txt": "full", "b.txt": "b" }, nextMeta, store.deps, {
      into: "cut",
    });
    expect(id).toBe("cut");
    const files = await store.files("cut");
    expect(Object.keys(files).toSorted()).toEqual([WORKSPACE_META_PATH, "a.txt", "b.txt"]);
    expect(files["a.txt"]).toBe("full");
    expect(metaOf(files)).toEqual(nextMeta);
    expect(store.isLocked("cut")).toBe(false);
  });

  test("retries an unfinished GitHub workspace whose stored metadata omitted template", async () => {
    const { template: _omitted, ...withoutTemplate } = META;
    const store = await catalog({
      cut: {
        [WORKSPACE_META_PATH]: serializeMeta({ ...withoutTemplate, state: INCOMPLETE }),
        "workspace/stale.txt": "old",
      },
    });
    const nextMeta: WorkspaceMeta = { ...META, template: "github" };
    expect(await createWorkspaceWithFiles({ "a.txt": "full" }, nextMeta, store.deps, { into: "cut" })).toBe(
      "cut",
    );
    expect(await store.files("cut")).toEqual({
      [WORKSPACE_META_PATH]: serializeMeta(nextMeta),
      "a.txt": "full",
    });
  });

  test("clears stale directories so a directory can become a file on a newer commit while preserving metadata", async () => {
    const store = await catalog({
      cut: {
        [WORKSPACE_META_PATH]: incomplete,
        "workspace/assets/logo.svg": "<svg/>",
        "workspace/old/nested/file.txt": "stale",
      },
    });
    expect(await store.dirs("cut")).toEqual(["assets", "old", "old/nested"]);
    expect(
      await createWorkspaceWithFiles({ assets: "plain file now" }, META, store.deps, { into: "cut" }),
    ).toBe("cut");
    expect(await store.files("cut")).toEqual({
      [WORKSPACE_META_PATH]: serializeMeta(META),
      assets: "plain file now",
    });
    expect(await store.dirs("cut")).toEqual([]);
  });

  test("a failed retry keeps the workspace, its marker, and closes the writer", async () => {
    const store = await catalog({ cut: { [WORKSPACE_META_PATH]: incomplete } });
    store.faults.write = new Error("disk full");
    const error = await rejectionOf(
      createWorkspaceWithFiles({ "a.txt": "a" }, META, store.deps, { into: "cut" }),
    );
    expect(String(error)).toContain("disk full");
    expect(metaOf(await store.files("cut"))?.state).toBe(INCOMPLETE);
    expect(store.isLocked("cut")).toBe(false);
  });

  test("refuses a workspace that is not an unfinished import, changes nothing, and closes", async () => {
    const store = await catalog({
      done: { [WORKSPACE_META_PATH]: serializeMeta(META), "workspace/mine.txt": "x" },
    });
    expect(
      await rejectionOf(createWorkspaceWithFiles({ "a.txt": "a" }, META, store.deps, { into: "done" })),
    ).toBeInstanceOf(NotIncompleteError);
    expect((await store.files("done"))["mine.txt"]).toBe("x");
    expect(store.isLocked("done")).toBe(false);
  });

  test("refuses a missing workspace without creating it", async () => {
    const store = await catalog();
    expect(
      await rejectionOf(createWorkspaceWithFiles({ "a.txt": "a" }, META, store.deps, { into: "gone" })),
    ).toBeInstanceOf(WorkspaceMissingError);
    expect(store.has("gone")).toBe(false);
  });

  test("refuses a busy workspace held by another tab without touching its files", async () => {
    const store = await catalog({
      busy: { [WORKSPACE_META_PATH]: incomplete, "workspace/keep.txt": "live" },
    });
    store.setLocked("busy", true);
    expect(
      await rejectionOf(createWorkspaceWithFiles({ "a.txt": "a" }, META, store.deps, { into: "busy" })),
    ).toBeInstanceOf(WorkspaceBusyError);
    expect((await store.files("busy"))["keep.txt"]).toBe("live");
    expect(store.isLocked("busy")).toBe(true);
  });

  test("two concurrent retries are exclusive, so the loser cannot clear files the winner wrote", async () => {
    const store = await catalog({
      race: { [WORKSPACE_META_PATH]: incomplete, "workspace/stale.txt": "old" },
    });
    const [first, second] = await Promise.allSettled([
      createWorkspaceWithFiles({ "winner.txt": "ok" }, META, store.deps, { into: "race" }),
      createWorkspaceWithFiles({ "loser.txt": "no" }, META, store.deps, { into: "race" }),
    ]);
    expect(first.status).toBe("fulfilled");
    expect(second.status === "rejected" && second.reason).toBeInstanceOf(WorkspaceBusyError);
    const files = await store.files("race");
    expect(files).toMatchObject({ "winner.txt": "ok" });
    expect(files["loser.txt"]).toBeUndefined();
    expect(store.isLocked("race")).toBe(false);
  });

  test("refuses a retry for a different GitHub owner, repo, ref, or subdir without clearing files", async () => {
    const store = await catalog({
      cut: { [WORKSPACE_META_PATH]: incomplete, "workspace/stale.txt": "keep" },
    });
    const github = {
      kind: "github",
      owner: "acme",
      repo: "demo",
      ref: "feature/x",
      subdir: "apps/web",
    } as const;
    const mismatches: WorkspaceMeta[] = [
      { ...META, source: { ...github, owner: "other" } },
      { ...META, source: { ...github, repo: "other" } },
      { ...META, source: { ...github, ref: "main" } },
      { ...META, source: { ...github, subdir: "" } },
      { name: "hono", created: META.created, template: "hono" },
    ];
    for (const wrong of mismatches) {
      // Each mismatch is checked on its own, against the same untouched workspace.
      // oxlint-disable-next-line no-await-in-loop
      const error = await rejectionOf(
        createWorkspaceWithFiles({ "a.txt": "a" }, wrong, store.deps, { into: "cut" }),
      );
      expect(error).toBeInstanceOf(RetrySourceMismatchError);
      // oxlint-disable-next-line no-await-in-loop
      expect((await store.files("cut"))["stale.txt"]).toBe("keep");
      expect(store.isLocked("cut")).toBe(false);
    }
  });

  test("refuses retrying an unfinished share workspace", async () => {
    const shareMeta: WorkspaceMeta = {
      name: "Shared workspace",
      created: META.created,
      source: { kind: "share", template: "blank" },
    };
    const store = await catalog({
      shared: {
        [WORKSPACE_META_PATH]: serializeMeta({ ...shareMeta, state: INCOMPLETE }),
        "workspace/a.txt": "keep",
      },
    });
    expect(
      await rejectionOf(
        createWorkspaceWithFiles({ "a.txt": "new" }, shareMeta, store.deps, { into: "shared" }),
      ),
    ).toBeInstanceOf(RetrySourceMismatchError);
    expect((await store.files("shared"))["a.txt"]).toBe("keep");
  });

  test("checks cancellation before clearing the project and closes the writer", async () => {
    const store = await catalog({
      cut: { [WORKSPACE_META_PATH]: incomplete, "workspace/assets/logo.svg": "<svg/>" },
    });
    const controller = new AbortController();
    store.hooks.afterReadMeta = () => controller.abort();
    const attempt = createWorkspaceWithFiles({ "a.txt": "a" }, META, store.deps, {
      into: "cut",
      signal: controller.signal,
    });
    expect(await rejectionOf(attempt)).toBeDefined();
    expect((await store.files("cut"))["assets/logo.svg"]).toBe("<svg/>");
    expect(store.log).not.toContain("remove");
    expect(store.isLocked("cut")).toBe(false);
  });

  test("checks cancellation after clearing, before writing new files, and closes the writer", async () => {
    const store = await catalog({
      cut: { [WORKSPACE_META_PATH]: incomplete, "workspace/stale.txt": "keep" },
    });
    const controller = new AbortController();
    store.hooks.beforeRemove = () => controller.abort();
    const attempt = createWorkspaceWithFiles({ "a.txt": "a" }, META, store.deps, {
      into: "cut",
      signal: controller.signal,
    });
    expect(await rejectionOf(attempt)).toBeDefined();
    expect(store.log).not.toContain("files");
    expect(store.isLocked("cut")).toBe(false);
  });

  test("closes the writer when reading the metadata or clearing the project fails", async () => {
    const readStore = await catalog({ cut: { [WORKSPACE_META_PATH]: incomplete } });
    readStore.faults.readMeta = new Error("read boom");
    const readError = await rejectionOf(
      createWorkspaceWithFiles({ "a.txt": "a" }, META, readStore.deps, { into: "cut" }),
    );
    expect(String(readError)).toContain("read boom");
    expect(readStore.isLocked("cut")).toBe(false);

    const removeStore = await catalog({
      cut: { [WORKSPACE_META_PATH]: incomplete, "workspace/assets/logo.svg": "<svg/>" },
    });
    removeStore.faults.remove = new Error("remove boom");
    const removeError = await rejectionOf(
      createWorkspaceWithFiles({ "c.txt": "3" }, META, removeStore.deps, { into: "cut" }),
    );
    expect(String(removeError)).toContain("remove boom");
    expect(removeStore.isLocked("cut")).toBe(false);
  });

  test("Retry accepts an incomplete GitHub import whose workspace.json omits or nulls name", async () => {
    const source = { kind: "github", owner: "acme", repo: "demo", ref: "main", subdir: "apps/web" } as const;
    const retryMeta: WorkspaceMeta = { ...META, source };
    const nameless = JSON.stringify({ state: INCOMPLETE, created: "2026-04-01T00:00:00.000Z", source });
    const nullName = JSON.stringify({
      name: null,
      state: INCOMPLETE,
      created: "2026-04-01T00:00:00.000Z",
      source,
    });
    expect(parseMeta(nameless)).toMatchObject({ name: "web", state: INCOMPLETE });
    expect(parseMeta(nullName)).toMatchObject({ name: "web", state: INCOMPLETE });

    const store = await catalog({
      nameless1: { [WORKSPACE_META_PATH]: nullName, "workspace/stale.txt": "old" },
    });
    const id = await createWorkspaceWithFiles(
      { "index.ts": "export const ok = 1;\n" },
      retryMeta,
      store.deps,
      {
        into: "nameless1",
      },
    );
    expect(id).toBe("nameless1");
    const files = await store.files("nameless1");
    expect(files["stale.txt"]).toBeUndefined();
    expect(files["index.ts"]).toBe("export const ok = 1;\n");
    expect(metaOf(files)).toEqual(retryMeta);
  });
});

function numberedFiles(count: number, prefix: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (let index = 0; index < count; index += 1) {
    files[`pkg-${Math.floor(index / 25)}/${prefix}-${index}.ts`] = `export const n = ${index};\n`;
  }
  return files;
}

describe("bulk imports over 1,024 files", () => {
  test("imports 1,500 files", async () => {
    const store = await catalog();
    const id = await createWorkspaceWithFiles(numberedFiles(1500, "file"), META, store.deps);
    const files = await store.files(id);
    expect(Object.keys(files)).toHaveLength(1501);
    expect(files["pkg-59/file-1499.ts"]).toBe("export const n = 1499;\n");
    expect(metaOf(files)?.state).toBeUndefined();
  }, 60_000);

  test("Retry clears 1,500 stale files and writes 1,500 new ones", async () => {
    const stale: Record<string, string> = {
      [WORKSPACE_META_PATH]: serializeMeta({ ...META, state: INCOMPLETE }),
    };
    for (let index = 0; index < 1500; index += 1) {
      stale[`workspace/old-${Math.floor(index / 25)}/stale-${index}.ts`] = "old";
    }
    const store = await catalog({ cut: stale });
    const fresh = numberedFiles(1500, "fresh");
    expect(await createWorkspaceWithFiles(fresh, META, store.deps, { into: "cut" })).toBe("cut");
    const files = await store.files("cut");
    expect(Object.keys(files).toSorted()).toEqual(
      [WORKSPACE_META_PATH].concat(Object.keys(fresh)).toSorted(),
    );
    expect(metaOf(files)).toEqual(META);
  }, 60_000);
});

/** A stored-metadata reader answering with `answer`. */
function stored(answer: "busy" | "missing" | WorkspaceMeta): ReadStoredMeta {
  return async () => {
    if (answer === "busy" || answer === "missing") return { status: answer };
    return { status: "idle", rawMeta: new TextEncoder().encode(serializeMeta(answer)) };
  };
}

describe("finding unfinished workspaces", () => {
  test("reports only workspaces whose marker is set", async () => {
    expect(await readIncomplete("a", stored({ ...META, state: INCOMPLETE }))).toMatchObject({ name: "demo" });
    expect(await readIncomplete("b", stored(META))).toBeUndefined();
    expect(await readIncomplete("c", stored("busy"))).toBeUndefined();
    expect(await readIncomplete("d", stored("missing"))).toBeUndefined();
  });

  test("Retry re-imports the recorded GitHub source into the same workspace", () => {
    const path = retryPath("cut1", META);
    expect(path).toBe("/github/acme/demo/tree/feature%2Fx/apps/web?into=cut1");
    expect(parseRoute((path ?? "").split("?")[0] ?? "")).toEqual({
      kind: "github",
      owner: "acme",
      repo: "demo",
      branch: "feature/x",
      subdir: "apps/web",
    });
    expect(retryPath("s", { ...META, source: { kind: "share", template: "blank" } })).toBeUndefined();
  });
});
