// How many browser tabs have this workspace open and live, for the status bar's sharing
// indicator. Each live tab says hello on a BroadcastChannel, answers others, repeats itself
// every few seconds and says goodbye when it closes or stops being live.
import { createSubscribable, type Subscribable } from "@shaulavo/workbench/core";

const HEARTBEAT_MS = 4000;
/** A tab not heard from for this long is gone (it crashed or its page froze). */
export const PEER_TTL_MS = 10_000;

type Message = { readonly kind: "hello" | "here" | "bye"; readonly tab: string };

/** Drops peers not heard from within the time limit. Returns the same map when nothing expired. */
export function prunePeers(peers: ReadonlyMap<string, number>, now: number): ReadonlyMap<string, number> {
  const alive = Array.from(peers).filter(([, seen]) => now - seen < PEER_TTL_MS);
  return alive.length === peers.size ? peers : new Map(alive);
}

function isMessage(value: unknown): value is Message {
  if (typeof value !== "object" || value === null) return false;
  const { kind, tab } = value as Record<string, unknown>;
  return typeof tab === "string" && (kind === "hello" || kind === "here" || kind === "bye");
}

export interface PresenceTracker {
  readonly count: Subscribable<number>;
  dispose(): void;
}

/**
 * Counts the tabs (this one included) that have `workspaceId` open while `live` is true.
 * Call `dispose()` when the workspace view unmounts.
 */
export function trackPresence(workspaceId: string, live: Subscribable<boolean>): PresenceTracker {
  if (typeof BroadcastChannel !== "function") {
    const count = createSubscribable(live.getSnapshot() ? 1 : 0);
    const stopLive = live.subscribe(() => count.set(live.getSnapshot() ? 1 : 0));
    return { count, dispose: stopLive };
  }
  let peers: ReadonlyMap<string, number> = new Map();
  const count = createSubscribable(live.getSnapshot() ? 1 : 0);
  const publish = () => count.set(live.getSnapshot() ? peers.size + 1 : 0);
  const tab = crypto.randomUUID();
  const channel = new BroadcastChannel(`sprockt:${workspaceId}:presence`);
  // A BroadcastChannel only reaches same-origin pages and takes no target origin.
  // oxlint-disable-next-line unicorn/require-post-message-target-origin
  const post = (kind: Message["kind"]) => channel.postMessage({ kind, tab } satisfies Message);

  channel.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
    if (!isMessage(data) || data.tab === tab) return;
    if (data.kind === "bye") {
      peers = new Map(Array.from(peers).filter(([id]) => id !== data.tab));
      publish();
      return;
    }
    peers = new Map(peers).set(data.tab, Date.now());
    publish();
    if (data.kind === "hello" && live.getSnapshot()) post("here");
  });

  const beat = setInterval(() => {
    if (live.getSnapshot()) post("here");
    peers = prunePeers(peers, Date.now());
    publish();
  }, HEARTBEAT_MS);
  const leave = () => post("bye");
  addEventListener("pagehide", leave);
  // Saying hello asks every other live tab to answer; losing liveness is a goodbye.
  let lastLive = live.getSnapshot();
  post(lastLive ? "hello" : "bye");
  const stopLive = live.subscribe(() => {
    const isLive = live.getSnapshot();
    publish();
    if (isLive === lastLive) return;
    lastLive = isLive;
    post(isLive ? "hello" : "bye");
  });

  return {
    count,
    dispose() {
      stopLive();
      clearInterval(beat);
      removeEventListener("pagehide", leave);
      leave();
      channel.close();
    },
  };
}
