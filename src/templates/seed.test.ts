import { describe, expect, test } from "bun:test";
import { rejectionOf } from "../files/test-project";
import { catalog } from "../importer/test-catalog";
import { INCOMPLETE, parseMeta, serializeMeta, WORKSPACE_META_PATH } from "../workspace/metadata";
import { createWorkspaceMeta } from "../workspace/workspace-meta";
import {
  renameWorkspace,
  retrySeedWorkspace,
  RetrySourceMismatchError,
  seedWorkspace,
  type RenameWorkspaceDeps,
} from "./seed";

type Store = Awaited<ReturnType<typeof catalog>>;

function renameDeps(store: Store): RenameWorkspaceDeps {
  return { open: (id) => store.deps.openExisting(id) };
}

const metaOf = (files: Record<string, string>) => parseMeta(files[WORKSPACE_META_PATH]);

describe("seedWorkspace (via shared createWorkspaceWithFiles)", () => {
  test("writes the incomplete marker first, then clears it on completion", async () => {
    const store = await catalog({ other: { "workspace/keep.txt": "precious" } });
    const states: (string | undefined)[] = [];
    store.hooks.afterMetaWrite = (_id, meta) => states.push(meta?.state);

    const result = await seedWorkspace("bun-sqlite", {}, store.deps);
    expect(states).toEqual([INCOMPLETE, undefined]);
    expect((await store.files("other"))["keep.txt"]).toBe("precious");
    expect((await store.files(result.id))["server.ts"]).toContain("bun:sqlite");
  });

  test("leaves the incomplete marker on failure without deleting the workspace", async () => {
    const store = await catalog();
    store.faults.write = new Error("quota exceeded");
    expect(String(await rejectionOf(seedWorkspace("hono", {}, store.deps)))).toContain("quota exceeded");
    expect(store.has("ws1")).toBe(true);
    expect(metaOf(await store.files("ws1"))?.state).toBe(INCOMPLETE);
    expect(store.isLocked("ws1")).toBe(false);
  });

  test("retrySeedWorkspace finishes a matching incomplete template and refuses finished, busy, missing, or mismatched ones", async () => {
    const partial = createWorkspaceMeta({ name: "my-hono", template: "hono", state: INCOMPLETE });
    const store = await catalog({
      part: { [WORKSPACE_META_PATH]: serializeMeta(partial), "workspace/stale.txt": "old" },
    });
    store.setLocked("part", true);

    // Busy while open in another tab: refuses without clearing stale files.
    expect(await retrySeedWorkspace("part", "hono", "my-hono", store.deps)).toEqual({ status: "busy" });
    expect((await store.files("part"))["stale.txt"]).toBe("old");

    // Missing workspace: refuses without recreating it.
    expect(await retrySeedWorkspace("gone", "hono", "my-hono", store.deps)).toEqual({ status: "missing" });
    expect(store.has("gone")).toBe(false);

    // A mismatched or unknown template is refused.
    store.setLocked("part", false);
    expect(await rejectionOf(retrySeedWorkspace("part", "vite-react", "my-hono", store.deps))).toBeInstanceOf(
      RetrySourceMismatchError,
    );
    expect(
      await rejectionOf(retrySeedWorkspace("part", "unknown-template", "my-hono", store.deps)),
    ).toBeInstanceOf(RetrySourceMismatchError);
    expect((await store.files("part"))["stale.txt"]).toBe("old");
    expect(store.isLocked("part")).toBe(false);

    // The matching template completes and clears stale files.
    const retried = await retrySeedWorkspace("part", "hono", "my-hono", store.deps);
    expect(retried.status).toBe("seeded");
    const files = await store.files("part");
    expect(files["stale.txt"]).toBeUndefined();
    expect(files["server.ts"]).toContain("Hono");
    expect(metaOf(files)?.state).toBeUndefined();

    // Retrying a completed workspace refuses.
    expect(await retrySeedWorkspace("part", "hono", "my-hono", store.deps)).toEqual({
      status: "already-ready",
    });
  });

  test("seedWorkspace and retrySeedWorkspace preserve defaultName for unnamed blank workspaces", async () => {
    const partial = createWorkspaceMeta({
      name: "workspace",
      template: "blank",
      defaultName: true,
      state: INCOMPLETE,
    });
    const store = await catalog({ blank: { [WORKSPACE_META_PATH]: serializeMeta(partial) } });
    const seeded = await seedWorkspace("blank", {}, store.deps);
    expect(seeded.meta.defaultName).toBe(true);

    const retried = await retrySeedWorkspace("blank", "blank", undefined, store.deps);
    expect(retried.status).toBe("seeded");
    if (retried.status === "seeded") {
      expect(retried.meta.name).toBe("workspace");
      expect(retried.meta.defaultName).toBe(true);
    }
    expect(metaOf(await store.files("blank"))?.defaultName).toBe(true);
  });
});

describe("renameWorkspace", () => {
  test("renames under the workspace's exclusive writer and returns busy if another tab owns it", async () => {
    const meta = {
      ...createWorkspaceMeta({ name: "old-name", template: "vite-react" }),
      pendingImport: {
        install: { command: "bun", args: ["install"] },
        dev: { command: "bun", args: ["run", "dev"] },
        port: 5173,
      },
    };
    const store = await catalog({ app: { [WORKSPACE_META_PATH]: serializeMeta(meta) } });
    store.setLocked("app", true);
    expect(await renameWorkspace("app", "new-name", renameDeps(store))).toEqual({ status: "busy" });
    expect(store.isLocked("app")).toBe(true);
    expect(metaOf(await store.files("app"))?.name).toBe("old-name");

    store.setLocked("app", false);
    const held: boolean[] = [];
    store.hooks.afterMetaWrite = (_id, _meta, isHeld) => held.push(isHeld);
    const renamed = await renameWorkspace("app", "renamed-app", renameDeps(store));
    expect(renamed.status).toBe("renamed");
    expect(held).toEqual([true]);
    expect(store.isLocked("app")).toBe(false);
    expect(store.openCalls).toEqual(["app", "app"]);
    expect(metaOf(await store.files("app"))).toEqual({ ...meta, name: "renamed-app" });
  });

  test("returns missing without recreating a deleted workspace", async () => {
    const store = await catalog();
    expect(await renameWorkspace("gone", "ghost", renameDeps(store))).toEqual({ status: "missing" });
    expect(store.has("gone")).toBe(false);
  });
});
