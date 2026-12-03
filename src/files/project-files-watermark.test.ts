// Save status from Waffle's watch watermark, with no commit forced per watch update. The root is
// a stand-in that only counts `sync` calls: watch updates must never reach the filesystem.
import { expect, test } from "bun:test";
import type { RootedFilesystem } from "@waffle-os/runtime";
import { createProjectFiles, type ProjectWatchCallbacks } from "./project-files";

function harness() {
  let syncs = 0;
  let through = 0n;
  const root = {
    async sync() {
      syncs += 1;
      return { kind: "durable", volume: "v", commit: 1n, throughMutation: through };
    },
  } as unknown as RootedFilesystem;
  let callbacks: ProjectWatchCallbacks | undefined;
  const files = createProjectFiles(
    { current: async () => root, reacquire() {} },
    (watching) => {
      callbacks = watching;
      return () => {};
    },
    { crawl: async () => [], dispose() {} },
  );
  if (!callbacks) throw new Error("the service did not start watching");
  return {
    files,
    watch: callbacks,
    syncs: () => syncs,
    commitThrough(mutation: bigint) {
      through = mutation;
    },
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a burst of watch updates forces no commit, and `saved` follows the durable watermark", async () => {
  const { files, watch, syncs } = harness();
  for (let mutation = 1n; mutation <= 500n; mutation += 1n) {
    watch.onMutation?.(mutation);
    watch.onUpdate([{ type: "change", name: `src/file-${mutation}.ts` }]);
  }
  await tick();
  expect(syncs()).toBe(0);
  expect(files.saveState.getSnapshot()).toBe("saving");

  watch.onDurable?.(499n);
  expect(files.saveState.getSnapshot()).toBe("saving");
  watch.onDurable?.(500n);
  expect(files.saveState.getSnapshot()).toBe("saved");
  // A late, older commit notice does not move it back.
  watch.onDurable?.(10n);
  expect(files.saveState.getSnapshot()).toBe("saved");
  await tick();
  expect(syncs()).toBe(0);
  files.dispose();
});

test("a watch gap takes one commit, and only its watermark clears the gap", async () => {
  const { files, watch, syncs, commitThrough } = harness();
  watch.onMutation?.(3n);
  watch.onDurable?.(3n);
  expect(files.saveState.getSnapshot()).toBe("saved");

  commitThrough(40n);
  watch.onUpdate("resync");
  expect(files.saveState.getSnapshot()).toBe("saving");
  await tick();
  expect(syncs()).toBe(1);
  expect(files.saveState.getSnapshot()).toBe("saved");
  files.dispose();
});
