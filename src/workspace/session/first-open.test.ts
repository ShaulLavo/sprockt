import { expect, test } from "bun:test";
import type { RootedFilesystem } from "@waffle-os/runtime";
import { createTestFilesystem } from "@waffle-os/runtime/testing/filesystem";
import { decorateRoot, rejectionOf } from "../../files/test-project";
import {
  INCOMPLETE,
  readMetaFile,
  updateMetaFile,
  writeMetaIf,
  type ImportPlan,
  type WorkspaceMeta,
} from "../metadata";
import { runFirstOpenPlan, type FirstOpenOutcome } from "./first-open";

const CREATED = "2026-11-29T06:00:00.000Z";

const PLAN: ImportPlan = {
  install: { command: "bun", args: ["install"] },
  dev: { command: "bun", args: ["run", "dev"] },
  port: 5173,
};

/** A workspace volume on Waffle's test filesystem whose metadata carries the first-open plan. */
async function workspace(extra: Partial<WorkspaceMeta> = {}) {
  const volume = await createTestFilesystem({ storage: "disk" });
  const filesystem = await volume.root("/");
  const meta = {
    name: "demo",
    created: CREATED,
    lastOpened: CREATED,
    pendingImport: PLAN,
    ...extra,
  } as WorkspaceMeta;
  await writeMetaIf(filesystem, meta, undefined);
  return { filesystem, signal: new AbortController().signal, dispose: () => volume.dispose() };
}

function accepting(seen: ImportPlan[]) {
  return async (plan: ImportPlan): Promise<FirstOpenOutcome> => {
    seen.push(plan);
    return "accepted";
  };
}

test("an accepted plan runs once: the next session finds it gone and the rest of the metadata kept", async () => {
  const opened = await workspace();
  try {
    const seen: ImportPlan[] = [];
    await runFirstOpenPlan(opened, accepting(seen));
    await runFirstOpenPlan(opened, accepting(seen));
    expect(seen).toEqual([PLAN]);
    expect(await readMetaFile(opened.filesystem)).toEqual({
      name: "demo",
      created: CREATED,
      lastOpened: CREATED,
    });
  } finally {
    await opened.dispose();
  }
});

test("a session that is already closing does not run the plan", async () => {
  const opened = await workspace();
  try {
    const controller = new AbortController();
    controller.abort();
    const seen: ImportPlan[] = [];
    await runFirstOpenPlan({ ...opened, signal: controller.signal }, accepting(seen));
    expect(seen).toEqual([]);
    expect((await readMetaFile(opened.filesystem))?.pendingImport).toEqual(PLAN);
  } finally {
    await opened.dispose();
  }
});

test("an incomplete workspace keeps its plan until the files are ready", async () => {
  const opened = await workspace({ state: INCOMPLETE });
  try {
    const seen: ImportPlan[] = [];
    await runFirstOpenPlan(opened, accepting(seen));
    expect(seen).toEqual([]);
    expect((await readMetaFile(opened.filesystem))?.pendingImport).toEqual(PLAN);
  } finally {
    await opened.dispose();
  }
});

test("a failed metadata write is reported and leaves the plan", async () => {
  const opened = await workspace();
  try {
    const failing: RootedFilesystem = decorateRoot(opened.filesystem, {
      replaceFile: (async () => {
        throw new Error("write failed");
      }) as RootedFilesystem["replaceFile"],
    });
    const error = await rejectionOf(
      runFirstOpenPlan({ ...opened, filesystem: failing }, async () => "accepted"),
    );
    expect(String(error)).toContain("write failed");
    expect((await readMetaFile(opened.filesystem))?.pendingImport).toEqual(PLAN);
  } finally {
    await opened.dispose();
  }
});

test("a rename made while the plan runs is kept, whether the handoff fails or is accepted", async () => {
  for (const outcome of ["failed", "accepted"] as const) {
    // Each outcome runs against its own workspace.
    // oxlint-disable-next-line no-await-in-loop
    const opened = await workspace();
    const handoff = Promise.withResolvers<FirstOpenOutcome>();
    const entered = Promise.withResolvers<void>();
    const attempt = runFirstOpenPlan(opened, () => {
      entered.resolve();
      return handoff.promise;
    });
    try {
      // oxlint-disable-next-line no-await-in-loop
      await entered.promise;
      // oxlint-disable-next-line no-await-in-loop
      await updateMetaFile(opened.filesystem, (meta) => meta && { ...meta, name: "renamed" });
      if (outcome === "failed") handoff.reject(new Error("startup failed"));
      else handoff.resolve("accepted");
      // oxlint-disable-next-line no-await-in-loop
      const settled = await attempt.then(
        () => "accepted",
        (error: unknown) => String(error),
      );
      expect(settled).toContain(outcome === "failed" ? "startup failed" : "accepted");
      // oxlint-disable-next-line no-await-in-loop
      const meta = await readMetaFile(opened.filesystem);
      expect(meta?.name).toBe("renamed");
      expect(meta?.pendingImport).toEqual(outcome === "failed" ? PLAN : undefined);
    } finally {
      // oxlint-disable-next-line no-await-in-loop
      await opened.dispose();
    }
  }
});

test("keeps intent through an unaccepted attempt and clears it after a later acceptance", async () => {
  const opened = await workspace();
  try {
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
  } finally {
    await opened.dispose();
  }
});

test("closing before acceptance leaves the plan available to the next session", async () => {
  const opened = await workspace();
  try {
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
  } finally {
    await opened.dispose();
  }
});
