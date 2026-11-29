import { expect, test } from "bun:test";
import { withWorkspaceMetaLock } from "../hint";
import {
  INCOMPLETE,
  readMetaFile,
  serializeMeta,
  writeMetaFile,
  type ImportPlan,
  type MetaFilesystem,
  type WorkspaceMeta,
} from "../metadata";
import { runFirstOpenPlan, type FirstOpenOutcome } from "./first-open";

const CREATED = "2026-11-29T06:00:00.000Z";

const PLAN: ImportPlan = {
  install: { command: "bun", args: ["install"] },
  dev: { command: "bun", args: ["run", "dev"] },
  port: 5173,
};

function workspace(id: string, extra: Partial<WorkspaceMeta> = {}) {
  let text = serializeMeta({
    name: "demo",
    created: CREATED,
    lastOpened: CREATED,
    pendingImport: PLAN,
    ...extra,
  });
  const filesystem: MetaFilesystem = {
    readFile: async () => new TextEncoder().encode(text),
    writeFile: async (_path, value) => {
      text = String(value);
    },
    mkdirp: async () => {},
    flush: async () => {},
  };
  return { id, filesystem, signal: new AbortController().signal };
}

test("two sessions opening the same workspace hand over the plan once", async () => {
  const opened = workspace("two-sessions");
  const seen: ImportPlan[] = [];
  const run = async (plan: ImportPlan) => {
    seen.push(plan);
    return "accepted" as const;
  };

  await Promise.all([runFirstOpenPlan(opened, run), runFirstOpenPlan({ ...opened }, run)]);
  await runFirstOpenPlan(opened, run);
  expect(seen).toEqual([PLAN]);
  expect(await readMetaFile(opened.filesystem)).toEqual({
    name: "demo",
    created: CREATED,
    lastOpened: CREATED,
  });
});

test("closing while waiting for metadata leaves the plan for the next session", async () => {
  const opened = workspace("cancelled-session");
  const gate = Promise.withResolvers<void>();
  const lock = withWorkspaceMetaLock(opened.id, () => gate.promise);
  const controller = new AbortController();
  const seen: ImportPlan[] = [];
  const run = async (plan: ImportPlan) => {
    seen.push(plan);
    return "accepted" as const;
  };

  const closing = runFirstOpenPlan({ ...opened, signal: controller.signal }, run);
  controller.abort();
  gate.resolve();
  await expect(closing).rejects.toHaveProperty("name", "AbortError");
  await lock;
  expect(seen).toEqual([]);

  await runFirstOpenPlan(opened, run);
  expect(seen).toEqual([PLAN]);
});

test("an incomplete workspace keeps its plan until the files are ready", async () => {
  const opened = workspace("incomplete", { state: INCOMPLETE });
  const seen: ImportPlan[] = [];
  await runFirstOpenPlan(opened, async (plan) => {
    seen.push(plan);
    return "accepted";
  });

  expect(seen).toEqual([]);
  expect((await readMetaFile(opened.filesystem))?.pendingImport).toEqual(PLAN);
});

test("a failed metadata write is reported and leaves the plan", async () => {
  const opened = workspace("write-failed");
  const failed = {
    ...opened,
    filesystem: {
      ...opened.filesystem,
      writeFile: async () => {
        throw new Error("write failed");
      },
    },
  };
  await expect(runFirstOpenPlan(failed, async () => "accepted")).rejects.toThrow("write failed");
  expect((await readMetaFile(opened.filesystem))?.pendingImport).toEqual(PLAN);
});

test("a failed handoff leaves the plan and releases the lock before a later rename", async () => {
  const opened = workspace("handoff-failed");
  const handoff = Promise.withResolvers<FirstOpenOutcome>();
  const entered = Promise.withResolvers<void>();
  const attempt = runFirstOpenPlan(opened, () => {
    entered.resolve();
    return handoff.promise;
  });
  await entered.promise;
  const rename = withWorkspaceMetaLock(opened.id, async () => {
    const meta = await readMetaFile(opened.filesystem);
    if (!meta) throw new Error("Missing workspace metadata");
    await writeMetaFile(opened.filesystem, { ...meta, name: "renamed" });
  });

  await rename;
  handoff.reject(new Error("startup failed"));
  await expect(attempt).rejects.toThrow("startup failed");
  expect(await readMetaFile(opened.filesystem)).toEqual({
    name: "renamed",
    created: CREATED,
    lastOpened: CREATED,
    pendingImport: PLAN,
  });
});

test("keeps intent through an unaccepted attempt and clears it after a later acceptance", async () => {
  const opened = workspace("retry");
  await runFirstOpenPlan(opened, async () => "retry");
  expect((await readMetaFile(opened.filesystem))?.pendingImport).toEqual(PLAN);

  const accepted = Promise.withResolvers<FirstOpenOutcome>();
  const entered = Promise.withResolvers<void>();
  const attempt = runFirstOpenPlan(opened, () => {
    entered.resolve();
    return accepted.promise;
  });
  await entered.promise;
  expect((await readMetaFile(opened.filesystem))?.pendingImport).toEqual(PLAN);
  accepted.resolve("accepted");
  await attempt;
  expect((await readMetaFile(opened.filesystem))?.pendingImport).toBeUndefined();
});

test("closing before acceptance leaves the plan available to the next session", async () => {
  const opened = workspace("closed");
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const accepted = Promise.withResolvers<FirstOpenOutcome>();
  const attempt = runFirstOpenPlan({ ...opened, signal: controller.signal }, () => {
    entered.resolve();
    return accepted.promise;
  });
  await entered.promise;
  controller.abort();
  accepted.resolve("accepted");
  await attempt;
  expect((await readMetaFile(opened.filesystem))?.pendingImport).toEqual(PLAN);
});
