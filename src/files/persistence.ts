// Tracks whether what the workspace holds has reached browser storage, from Waffle's own
// numbers: every change carries the volume's mutation number (a publication returns it, and the
// watch reports it), and every commit says through which mutation it is durable (a durable watch
// batch, a durable receipt, a sync result). "saved" means every mutation seen is covered.
//
// Nothing here flushes. Waffle commits shortly after the namespace goes quiet and reports it on
// the watch; the few user actions that need a receipt ask for one themselves (project-files.ts).

export type SaveState = "saved" | "saving" | "failed";

/** A write that is running. End it with the mutation it made, when Waffle reported one. */
type EndWrite = (mutation?: bigint) => void;

export interface Persistence {
  readonly state: SaveState;
  /** A write is starting. Call the returned function when it ended, whether it worked or not. */
  begin(): EndWrite;
  /** A change Waffle numbered (a watch batch or a publication) exists in memory. */
  observe(mutation: bigint): void;
  /** Waffle committed every mutation through `throughMutation`. Never moves the watermark back. */
  durable(throughMutation: bigint): void;
  /**
   * Changes may have gone unseen (a watch gap): "saved" waits until the caller has a commit made
   * after this call and passes its watermark to the returned function. A later gap supersedes it.
   */
  unknown(): (throughMutation: bigint) => void;
  /** Clears a failure once a later durable write succeeded. */
  clearFailure(): void;
  /** A durable write's outcome is lost, so `state` reports `"failed"` until recovered. */
  fail(reason: unknown): void;
  /**
   * Resolves once every change made before this call is durable, including writes still running
   * at the call; later changes do not hold it up. Rejects when saving failed. Never flushes.
   */
  settled(): Promise<void>;
  /** Storage is gone (another tab took the workspace): the state stays `failed`. */
  stop(reason: Error): void;
}

interface Waiter {
  /** The mutation the watermark has to reach. */
  target: bigint;
  /** Writes running at the call: their mutations raise `target` when they end. */
  readonly writes: Set<number>;
  resolve(): void;
  reject(reason: unknown): void;
}

export function createPersistence(report: (state: SaveState) => void): Persistence {
  let observed = 0n;
  let watermark = 0n;
  /** Set by a gap until a commit made after it reports in; counts gaps so a stale one cannot clear it. */
  let blind: number | undefined;
  let gaps = 0;
  let nextWrite = 0;
  const running = new Set<number>();
  let stopped = false;
  let failure: unknown;
  let waiters: Waiter[] = [];

  function current(): SaveState {
    if (failure !== undefined) return "failed";
    const covered = observed <= watermark && blind === undefined;
    return running.size > 0 || !covered ? "saving" : "saved";
  }

  function done(waiter: Waiter): boolean {
    return waiter.writes.size === 0 && waiter.target <= watermark && blind === undefined;
  }

  function publish(): void {
    report(current());
    const waiting = waiters;
    waiters = [];
    for (const waiter of waiting) {
      if (failure !== undefined) waiter.reject(failure);
      else if (done(waiter)) waiter.resolve();
      else waiters.push(waiter);
    }
  }

  function observe(mutation: bigint): void {
    if (mutation > observed) observed = mutation;
  }

  return {
    get state() {
      return current();
    },
    begin() {
      const id = nextWrite++;
      running.add(id);
      publish();
      return (mutation) => {
        if (!running.delete(id)) return;
        if (mutation !== undefined) observe(mutation);
        for (const waiter of waiters) {
          if (!waiter.writes.delete(id) || mutation === undefined) continue;
          if (mutation > waiter.target) waiter.target = mutation;
        }
        publish();
      };
    },
    observe(mutation) {
      observe(mutation);
      publish();
    },
    durable(throughMutation) {
      if (throughMutation > watermark) watermark = throughMutation;
      publish();
    },
    unknown() {
      const gap = ++gaps;
      blind = gap;
      publish();
      return (throughMutation) => {
        if (throughMutation > watermark) watermark = throughMutation;
        if (blind === gap) blind = undefined;
        publish();
      };
    },
    clearFailure() {
      if (stopped || failure === undefined) return;
      failure = undefined;
      publish();
    },
    fail(reason) {
      failure = reason ?? new Error("Saving to browser storage failed");
      publish();
    },
    settled() {
      if (failure !== undefined) return Promise.reject(failure);
      const waiter: Omit<Waiter, "resolve" | "reject"> = {
        target: observed,
        writes: new Set(running),
      };
      if (done({ ...waiter, resolve() {}, reject() {} })) return Promise.resolve();
      return new Promise<void>((resolve, reject) => waiters.push({ ...waiter, resolve, reject }));
    },
    stop(reason) {
      stopped = true;
      failure = reason;
      publish();
    },
  };
}
