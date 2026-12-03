import { expect, test } from "bun:test";
import type { RootedFilesystem, WatchBatch, WatchChange } from "@waffle-os/runtime";
import { createTestProject } from "./test-project";
import { watchRoot, type WatchUpdate } from "./watch";

const encoder = new TextEncoder();

function change(kind: WatchChange["kind"], path: string, from?: string): WatchChange {
  return {
    kind,
    entryKind: "file",
    path: encoder.encode(path),
    ...(from === undefined ? {} : { from: encoder.encode(from) }),
  } as WatchChange;
}

const changes = (mutation: bigint, ...list: WatchChange[]): WatchBatch => ({
  kind: "changes",
  mutation,
  changes: list,
});
const gap = (reason: "overflow" | "reopened" | "replaced"): WatchBatch => ({ kind: "gap", reason });
const durable = (throughMutation: bigint): WatchBatch =>
  ({ kind: "durable", receipt: { kind: "durable", volume: "v", commit: 1n, throughMutation } }) as WatchBatch;

function describe(update: WatchUpdate): string {
  if (update === "resync") return "resync";
  return `events ${update.map((event) => `${event.type}:${event.name}`).join(",")}`;
}

/**
 * Roots whose watch plays one script each, in order of acquisition. A script ends by waiting for
 * the watch to be stopped, like a live watch with nothing more to say.
 */
function scriptedRoots(scripts: WatchBatch[][], log: string[]) {
  let acquired = 0;
  return async (): Promise<RootedFilesystem> => {
    const script = scripts[acquired] ?? [];
    acquired += 1;
    log.push(`acquire ${acquired}`);
    return {
      watch({ signal }: { signal: AbortSignal }) {
        return (async function* () {
          yield* script;
          await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        })();
      },
    } as unknown as RootedFilesystem;
  };
}

async function run(scripts: WatchBatch[][], options: { resyncOnFirstOpen?: boolean } = {}) {
  const log: string[] = [];
  const done = Promise.withResolvers<void>();
  const stop = watchRoot({
    ...options,
    acquire: scriptedRoots(scripts, log),
    onStateChange: (watching) => log.push(`watching:${watching}`),
    onMutation: (mutation) => log.push(`mutation ${mutation}`),
    onDurable: (through) => log.push(`durable ${through}`),
    onUpdate: (update) => log.push(describe(update)),
  });
  // Every scripted batch is delivered on its own turn; a few turns let the last one land.
  setTimeout(done.resolve, 20);
  await done.promise;
  stop();
  await new Promise((resolve) => setTimeout(resolve, 0));
  return log;
}

test("changes arrive as events relative to the root, with their mutation first; a rename reports both names", async () => {
  const log = await run([
    [changes(4n, change("modify", "src/a.ts"), change("create", "b.ts"), change("rename", "c.ts", "old.ts"))],
  ]);
  expect(log).toEqual([
    "acquire 1",
    "watching:true",
    "mutation 4",
    "events change:src/a.ts,rename:b.ts,rename:c.ts,rename:old.ts",
    "watching:false",
  ]);
});

test("a durable batch is a commit notice, not a change", async () => {
  const log = await run([[changes(2n, change("modify", "a.ts")), durable(2n)]]);
  expect(log).toContain("durable 2");
  expect(log.filter((entry) => entry.startsWith("events"))).toHaveLength(1);
});

test("an overflow resyncs on the same watch, which goes on", async () => {
  const log = await run([[gap("overflow"), changes(9n, change("modify", "after.ts"))]]);
  expect(log).toEqual([
    "acquire 1",
    "watching:true",
    "resync",
    "mutation 9",
    "events change:after.ts",
    "watching:false",
  ]);
});

test("a terminal gap acquires the root again, registers the watch on it, and only then resyncs", async () => {
  for (const reason of ["reopened", "replaced"] as const) {
    // The script's changes after the gap belong to a dead watch and are never read.
    // oxlint-disable-next-line no-await-in-loop
    const log = await run([
      [gap(reason), changes(1n, change("modify", "lost.ts"))],
      [changes(2n, change("modify", "new.ts"))],
    ]);
    expect(log).toEqual([
      "acquire 1",
      "watching:true",
      "watching:false",
      "acquire 2",
      "watching:true",
      "resync",
      "mutation 2",
      "events change:new.ts",
      "watching:false",
    ]);
  }
});

test("the first registration resyncs only when asked to", async () => {
  expect(await run([[]])).not.toContain("resync");
  const log = await run([[]], { resyncOnFirstOpen: true });
  expect(log).toEqual(["acquire 1", "watching:true", "resync", "watching:false"]);
});

test("a real watch reports changes made through another binding of the project", async () => {
  const project = await createTestProject();
  const updates: string[] = [];
  const binding = project.bindProject();
  const stop = watchRoot({
    acquire: () => binding.current(),
    onUpdate: (update) => updates.push(describe(update)),
  });
  const seen = (name: string) => updates.some((update) => update.includes(name));
  try {
    // The watch registers asynchronously: write probes until one is reported, so the watch is live.
    const deadline = Date.now() + 10_000;
    for (let probe = 0; !seen("probe-") && Date.now() < deadline; probe += 1) {
      // oxlint-disable-next-line no-await-in-loop
      await project.writeRaw(`/workspace/probe-${probe}.txt`, "probe");
      // oxlint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await project.writeRaw("/workspace/src/from-shell.ts", "shell");
    while (!seen("src/from-shell.ts") && Date.now() < deadline) {
      // oxlint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(seen("src/from-shell.ts")).toBe(true);
  } finally {
    stop();
    await project.dispose();
  }
});
