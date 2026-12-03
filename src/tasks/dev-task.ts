// The dev-server task's lifecycle in the tab that owns the workspace: start it once, report
// whether it is starting or running, and stop it. Only one tab has a workspace at a time
// (Waffle's workspace lease), so there is no other tab to hand the server to.
//
// No React and no shell here; tasks/dev-server.ts supplies both.

export type DevServerStatus = "stopped" | "starting" | "running";

/** The server's process. */
export interface ServerProcess {
  /** The command that runs, for display. */
  readonly command: string;
  /** The task's prerequisite completed successfully. */
  readonly setup?: "complete";
  /** True once the task is ready. False when it ends before reaching readiness. */
  readonly ready: Promise<boolean>;
  /** Resolves when the process has ended, by itself or after `stop`. Never rejects. */
  readonly exited: Promise<void>;
  /** Asks the process to end. */
  stop(): void;
}

/** The ports this tab's programs listen on. */
interface LocalPorts {
  current(): readonly number[];
  subscribe(listener: () => void): () => void;
}

export interface DevTaskOptions<Command> {
  readonly ports: LocalPorts;
  /** What starts the project's server, or nothing when it has none. */
  command(ensureSetup: boolean): Promise<Command | undefined>;
  /**
   * Runs `command`. Once `signal` is aborted the server is no longer wanted, and whatever is
   * still being created has to end at once.
   */
  spawn(command: Command, signal: AbortSignal): Promise<ServerProcess>;
  /** A start that failed for a reason other than being stopped. */
  onError(error: unknown): void;
}

export interface DevTask {
  status(): DevServerStatus;
  subscribe(listener: (status: DevServerStatus) => void): () => void;
  /**
   * Starts the server unless it is starting or running. The start is claimed before anything
   * is awaited, so a second call joins the first, and `stop` or `dispose` cancel it at whatever
   * point it has reached. Resolves false when the project has nothing to start.
   */
  start(ensureSetup?: boolean): Promise<boolean>;
  /** Starts the task and waits until it is ready (after setup, when required), or it ended. */
  startAndWait(signal: AbortSignal, requireSetup: boolean): Promise<boolean>;
  stop(): void;
  /** Stops the server and waits until its process ended. */
  dispose(): Promise<void>;
}

interface Run {
  readonly controller: AbortController;
  process?: ServerProcess;
  ready: boolean;
  /** Settles once the process ended and the run let go of everything. */
  done?: Promise<void>;
}

const aborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });

export function createDevTask<Command>(options: DevTaskOptions<Command>): DevTask {
  const listeners = new Set<(status: DevServerStatus) => void>();
  let run: Run | undefined;
  /** The start under way, which every `start` call until it settles shares. */
  let starting: Promise<boolean> | undefined;

  function status(): DevServerStatus {
    if (!run) return "stopped";
    return run.ready && options.ports.current().length > 0 ? "running" : "starting";
  }

  function emit(): void {
    const current = status();
    for (const listener of listeners) listener(current);
  }

  function markReady(current: Run, ready: boolean): void {
    if (!ready || current.controller.signal.aborted) return;
    current.ready = true;
    emit();
  }

  async function serve(current: Run, command: Command): Promise<void> {
    const { signal } = current.controller;
    const unsubscribe = options.ports.subscribe(emit);
    try {
      const process = await options.spawn(command, signal);
      current.process = process;
      void process.ready.then((ready) => markReady(current, ready));
      await Promise.race([process.exited, aborted(signal)]);
      process.stop();
      await process.exited;
    } catch (error) {
      // A stopped start is no failure.
      if (!signal.aborted) options.onError(error);
    } finally {
      unsubscribe();
      if (run === current) run = undefined;
      emit();
    }
  }

  async function begin(ensureSetup: boolean): Promise<boolean> {
    if (run) return true;
    // Claimed here, before the first await: the status is "starting" from this moment.
    const current: Run = { controller: new AbortController(), ready: false };
    run = current;
    emit();
    let command: Command | undefined;
    try {
      command = await options.command(ensureSetup);
    } finally {
      // Nothing to start, or the lookup failed: the claim is given back.
      if (run === current && command === undefined) {
        run = undefined;
        emit();
      }
    }
    // Stopped or disposed while the command was looked up: nothing starts.
    if (current.controller.signal.aborted) return true;
    if (command === undefined) return false;
    current.done = serve(current, command);
    return true;
  }

  function start(ensureSetup = false): Promise<boolean> {
    if (starting) return starting;
    const mine = begin(ensureSetup);
    starting = mine;
    const settled = () => {
      if (starting === mine) starting = undefined;
    };
    mine.then(settled, settled);
    return mine;
  }

  function startAndWait(signal: AbortSignal, requireSetup: boolean): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    const accepted = Promise.withResolvers<boolean>();
    const check = () => {
      if (status() === "stopped") return accepted.resolve(false);
      if (run?.ready) accepted.resolve(!requireSetup || run.process?.setup === "complete");
    };
    const abort = () => accepted.resolve(false);
    listeners.add(check);
    signal.addEventListener("abort", abort, { once: true });
    void start(requireSetup).then((queued) => (queued ? check() : accepted.resolve(false)), accepted.reject);
    return accepted.promise.finally(() => {
      listeners.delete(check);
      signal.removeEventListener("abort", abort);
    });
  }

  function stop(): void {
    const current = run;
    starting = undefined;
    if (!current) return;
    run = undefined;
    current.controller.abort();
    emit();
  }

  return {
    status,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start,
    startAndWait,
    stop,
    async dispose() {
      const done = run?.done;
      stop();
      listeners.clear();
      await done;
    },
  };
}
