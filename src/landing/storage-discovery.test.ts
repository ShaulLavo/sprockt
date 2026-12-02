import { expect, test } from "bun:test";
import { previewIdentity } from "../preview/identity";
import type { IdentityStore } from "../preview/identity-store";
import { deleteIdleWorkspaceStorage, inspectIdleWorkspaceMeta } from "./storage-discovery";

const settle = async () => {
  for (let turn = 0; turn < 30; turn += 1) {
    // oxlint-disable-next-line no-await-in-loop
    await Promise.resolve();
  }
};

function createWorkspaceWorld() {
  const nonces = new Map<string, string>();
  const store: IdentityStore & { failing: boolean } = {
    failing: false,
    async claim(key, fresh) {
      const stored = nonces.get(key) ?? fresh;
      nonces.set(key, stored);
      return stored;
    },
    async forget(key) {
      if (store.failing) throw new Error("the nonce store is not available");
      nonces.delete(key);
    },
  };

  let exists = false;
  let openTabs = 0;
  let held = false;
  let removals = 0;
  let pause: PromiseWithResolvers<void> | undefined;
  const waiting: (() => void)[] = [];

  const world = {
    store,
    nonces,
    get exists() {
      return exists;
    },
    get openTabs() {
      return openTabs;
    },
    get held() {
      return held;
    },
    get removals() {
      return removals;
    },
    set pause(value: PromiseWithResolvers<void> | undefined) {
      pause = value;
    },
    get pause() {
      return pause;
    },
    async openTab(): Promise<{ identity: string; close(): void }> {
      // oxlint-disable-next-line no-await-in-loop
      while (world.held) await new Promise<void>((resolve) => waiting.push(resolve));
      openTabs += 1;
      exists = true;
      const identity = await previewIdentity("abc", store);
      return { identity, close: () => void (openTabs -= 1) };
    },
    deleteWorkspace: (async (_selection, options) => {
      if (openTabs > 0 || held) return "busy";
      held = true;
      try {
        await options?.beforeDelete?.();
        await pause?.promise;
        removals += 1;
        const existed = exists;
        exists = false;
        return existed ? "deleted" : "missing";
      } finally {
        held = false;
        for (const wake of waiting.splice(0)) wake();
      }
    }) as NonNullable<Parameters<typeof deleteIdleWorkspaceStorage>[1]>["deleteWorkspace"],
  };

  const remove = () =>
    deleteIdleWorkspaceStorage("sprockt-abc", {
      deleteWorkspace: world.deleteWorkspace,
      forgetIdentity: (name) => world.store.forget(name),
      hasBrowserStorage: () => true,
    });

  return { world, remove };
}

test("a workspace deleted and created again gets a new identity", async () => {
  const { world, remove } = createWorkspaceWorld();
  const first = await world.openTab();
  first.close();
  expect(await remove()).toBe("deleted");
  expect(world.nonces.size).toBe(0);
  const second = await world.openTab();
  expect(second.identity).not.toBe(first.identity);
});

test("a tab recreating a workspace while it is being deleted cannot claim the old nonce", async () => {
  const { world, remove } = createWorkspaceWorld();
  const before = await world.openTab();
  before.close();

  world.pause = Promise.withResolvers<void>();
  const deleting = remove();
  await settle();
  expect(world.held).toBe(true);

  const recreating = world.openTab();
  await settle();
  expect(world.openTabs).toBe(0);
  expect(world.nonces.size).toBe(0);

  world.pause.resolve();
  expect(await deleting).toBe("deleted");
  const recreated = await recreating;
  expect(recreated.identity).not.toBe(before.identity);
  const later = await world.openTab();
  expect(later.identity).toBe(recreated.identity);
  expect(world.nonces.size).toBe(1);
});

test("an open workspace is not deleted and keeps its identity", async () => {
  const { world, remove } = createWorkspaceWorld();
  const tab = await world.openTab();
  expect(await remove()).toBe("busy");
  expect(world.removals).toBe(0);
  expect(world.exists).toBe(true);
  const other = await world.openTab();
  expect(other.identity).toBe(tab.identity);
});

test("an identity that cannot be forgotten fails deletion and keeps storage intact", async () => {
  const { world, remove } = createWorkspaceWorld();
  const tab = await world.openTab();
  tab.close();
  world.store.failing = true;
  await expect(remove()).rejects.toThrow("not available");
  expect(world.removals).toBe(0);
  expect(world.exists).toBe(true);
  expect(world.held).toBe(false);
  const again = await world.openTab();
  expect(again.identity).toBe(tab.identity);
});

test("storage that is already gone still has its identity forgotten", async () => {
  const { world, remove } = createWorkspaceWorld();
  world.nonces.set("sprockt-abc", "11111111-1111-4111-8111-111111111111");
  expect(await remove()).toBe("missing");
  expect(world.nonces.size).toBe(0);
});

test("inspectIdleWorkspaceMeta preserves unreadable storage instead of mapping it to missing", async () => {
  const err = new Error("corrupt metadata");
  expect(
    await inspectIdleWorkspaceMeta("sprockt-abc", "/.sprockt/workspace.json", {
      openIdleWorkspace: (async () => ({
        status: "unreadable",
        error: err,
      })) as unknown as NonNullable<Parameters<typeof inspectIdleWorkspaceMeta>[2]>["openIdleWorkspace"],
    }),
  ).toEqual({ status: "unreadable", error: err });

  expect(
    await inspectIdleWorkspaceMeta("sprockt-abc", "/.sprockt/workspace.json", {
      openIdleWorkspace: (async () => "missing") as NonNullable<
        Parameters<typeof inspectIdleWorkspaceMeta>[2]
      >["openIdleWorkspace"],
    }),
  ).toEqual({ status: "missing" });

  expect(
    await inspectIdleWorkspaceMeta("sprockt-abc", "/.sprockt/workspace.json", {
      openIdleWorkspace: (async () => "busy") as NonNullable<
        Parameters<typeof inspectIdleWorkspaceMeta>[2]
      >["openIdleWorkspace"],
    }),
  ).toEqual({ status: "busy" });
});
