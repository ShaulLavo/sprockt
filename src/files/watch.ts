// Watches a rooted part of the workspace filesystem from the page, so the IDE follows changes
// made by the shell, by Bun, or by the page itself.
//
// Waffle's recursive watch does not end on its own. It reports a `gap` instead:
// - `overflow`: changes were dropped, but the watch goes on. The listener resyncs.
// - `reopened` or `replaced`: the watched root itself went away (an unmount, or the directory
//   was replaced). The root is acquired again, the watch registered on it, and only then does
//   the listener resync, so nothing between the old watch's end and the new one is missed.
// `durable` batches are commit notices, not changes: Waffle committed every mutation through
// the receipt's `throughMutation`. Save status compares that with the changes' `mutation`.
import type { RootedFilesystem, Runtime, WatchChange } from "@waffle-os/runtime";
import { entryName } from "../lib/fs/rooted";

/** A change below the watched root. `name` is relative to that root, without a leading slash. */
export interface WatchEvent {
  /** `rename`: an entry appeared, went away or moved. `change`: a file's content or metadata. */
  readonly type: "change" | "rename";
  readonly name: string;
}

/**
 * Either the next events, or `"resync"`: events may have been lost, so the listener reconciles
 * its view with what is on disk now.
 */
export type WatchUpdate = readonly WatchEvent[] | "resync";

export interface WatchRootOptions {
  /** The root to watch. Called again after a terminal gap: it has to bind afresh. */
  acquire(): Promise<RootedFilesystem>;
  onUpdate(update: WatchUpdate): void;
  /** Called when a watch is registered (`true`) and when it ends (`false`). */
  onStateChange?(watching: boolean): void;
  /** The volume mutation a batch of changes made, before its events are delivered. */
  onMutation?(mutation: bigint): void;
  /** Waffle committed every mutation through `throughMutation`. */
  onDurable?(throughMutation: bigint): void;
  /**
   * Also resync after the first registration, for a listener that takes its first inventory
   * only once the watch is registered and so misses nothing in between.
   */
  resyncOnFirstOpen?: boolean;
}

function eventsOf(changes: readonly WatchChange[]): WatchEvent[] {
  const events: WatchEvent[] = [];
  for (const change of changes) {
    const type = change.kind === "modify" || change.kind === "metadata" ? "change" : "rename";
    const name = entryName(change.path);
    if (name !== undefined) events.push({ type, name });
    const from = change.from && entryName(change.from);
    if (from !== undefined) events.push({ type: "rename", name: from });
  }
  return events;
}

function deliver(options: WatchRootOptions, mutation: bigint, changes: readonly WatchChange[]): void {
  options.onMutation?.(mutation);
  options.onUpdate(eventsOf(changes));
}

/**
 * Pumps one registered watch. Resolves true when it ended with a terminal gap (the root has to
 * be acquired again), false when it ended because the watch was stopped.
 */
async function pump(
  root: RootedFilesystem,
  options: WatchRootOptions,
  signal: AbortSignal,
  resync: boolean,
): Promise<boolean> {
  const batches = root.watch({ recursive: true, signal })[Symbol.asyncIterator]();
  options.onStateChange?.(true);
  try {
    // Registered first, then reconciled: a change in between is seen by one or the other.
    if (resync) options.onUpdate("resync");
    while (!signal.aborted) {
      // Batches arrive one after another; there is nothing to run in parallel.
      // oxlint-disable-next-line no-await-in-loop
      const next = await batches.next();
      if (next.done) return false;
      const batch = next.value;
      if (batch.kind === "durable") options.onDurable?.(batch.receipt.throughMutation);
      else if (batch.kind === "changes") deliver(options, batch.mutation, batch.changes);
      else if (batch.reason === "overflow") options.onUpdate("resync");
      else return true;
    }
    return false;
  } finally {
    options.onStateChange?.(false);
    void batches.return?.().catch(() => {});
  }
}

async function run(options: WatchRootOptions, signal: AbortSignal): Promise<void> {
  let resync = options.resyncOnFirstOpen === true;
  while (!signal.aborted) {
    // A terminal gap acquires the root again; each round waits for the one before it.
    // oxlint-disable-next-line no-await-in-loop
    const root = await options.acquire();
    // oxlint-disable-next-line no-await-in-loop
    if (!(await pump(root, options, signal, resync))) return;
    resync = true;
  }
}

/** Watches until the returned function is called. A watch that fails is reported and stops. */
export function watchRoot(options: WatchRootOptions): () => void {
  const lifetime = new AbortController();
  void run(options, lifetime.signal).catch((error: unknown) => {
    if (!lifetime.signal.aborted) console.warn("The file watcher failed", error);
  });
  return () => lifetime.abort();
}

/**
 * Watches the runtime's whole namespace from `/`: event names are relative to the filesystem
 * root (`workspace/src/main.ts`). Returns the function that stops watching.
 */
export function watchFilesystemEvents(
  runtime: Runtime,
  onUpdate: (update: WatchUpdate) => void,
  options: Pick<WatchRootOptions, "resyncOnFirstOpen" | "onStateChange"> = {},
): () => void {
  let current: Promise<RootedFilesystem> | undefined;
  const release = (): void => {
    void current?.then((root) => root.close()).catch(() => {});
    current = undefined;
  };
  const stop = watchRoot({
    ...options,
    onUpdate,
    acquire: () => {
      release();
      current = runtime.filesystem.root("/");
      return current;
    },
  });
  return () => {
    stop();
    release();
  };
}
