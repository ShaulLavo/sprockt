// Workspace-owned terminal sessions. TerminalStore owns every bash-web BrowserSession directly,
// feeds a single onOutput callback through a Ground-aligned 256 KiB replay ring (64 KiB ECMA-48
// sequence-boundary cap), separates task admission (waitForProcess) from view attachment
// (attachView), and joins all in-flight disposals on shutdown().
import { BrowserSession, type SessionOptions } from "bash-web/session";
import {
  createSubscribable,
  type Subscribable,
  type TerminalAttachment,
  type TerminalStreamEvent,
} from "@shaulavo/workbench/core";
import type { Runtime } from "@waffle-os/runtime";
import type { ShellSettings } from "../runtime/boot";
import { TerminalReplayRing, type ReplayGroundTransition, type ReplayRingFeedResult } from "./replay-ring";
import type {
  SessionState,
  TerminalHandle,
  TerminalProcess,
  TerminalSize,
  TerminalViewBinding,
} from "./session";
import {
  addTab,
  closeTab,
  cycleTab,
  NO_TABS,
  renameTab,
  selectTab,
  shellTitle,
  unsplit,
  type TerminalTabs,
} from "./tabs";

interface NewTerminal {
  /** The tab's name; defaults to "bash", "bash 2" and so on. */
  readonly title?: string;
  /** Keep `title` pinned instead of letting OSC shell title sequences replace it. */
  readonly named?: boolean;
  /** `split` opens the tab to the right of the shown one. */
  readonly placement?: "tab" | "split";
}

type TerminalProcessWaitResult =
  | { readonly ok: true; readonly process: TerminalProcess }
  | {
      readonly ok: false;
      readonly reason: "closed" | "aborted" | "exited" | "failed";
      readonly message?: string;
    };

/** Minimal BrowserSession surface required by TerminalStore (allows fast fake sessions in tests). */
export interface ManagedBrowserSession {
  readonly lastExit: number;
  readonly running: boolean;
  /** Settles once the shell has exited and its output is drained, with the shell's exit status. */
  readonly done: Promise<{ readonly code: number }>;
  submit(command: string): Promise<void>;
  input(data: string | Uint8Array): void;
  interrupt(): void;
  resize(cols: number, rows: number): void;
  markRendered(): void;
  dispose(): Promise<void>;
}

type CreateBrowserSession = (options: SessionOptions) => Promise<ManagedBrowserSession>;

export interface TerminalStoreOptions {
  readonly runtime: Runtime;
  readonly shell: ShellSettings;
  readonly createSession?: CreateBrowserSession;
}

interface AttachViewOptions {
  readonly initialSize: { readonly cols: number; readonly rows: number };
  readonly signal: AbortSignal;
  readonly onEvent: (event: TerminalStreamEvent) => void;
}

export interface TerminalStore {
  readonly tabs: Subscribable<TerminalTabs>;
  readonly states: Subscribable<Readonly<Record<string, SessionState>>>;
  /** The shell state of one tab; `starting` until the process reports otherwise. */
  stateOf(id: string): SessionState;
  /** Opens a tab, starts its workspace-owned BrowserSession immediately, and returns its id. */
  create(options?: NewTerminal): string;
  /** Closes a tab and disposes its BrowserSession (tracked until settled for shutdown()). */
  close(id: string): void;
  rename(id: string, title: string): void;
  select(id: string): void;
  cycle(direction: 1 | -1): void;
  /** Splits the panel with a new shell, or ends the split if there is one. */
  toggleSplit(): void;
  /** Live process handle of a booted tab (undefined while starting or after exit/failure/close). */
  process(id: string): TerminalProcess | undefined;
  /** Resolves once `id` boots its workspace-owned process, or reports why startup ended. */
  waitForProcess(id: string, signal?: AbortSignal): Promise<TerminalProcessWaitResult>;
  /** Combined process + optional view handle for UI actions and Playwright diagnostics. */
  handle(id: string): TerminalHandle | undefined;
  /** Attaches a UI renderer view to a live, exited, or failed session still in the tab list. */
  attachView(id: string, options: AttachViewOptions): Promise<TerminalAttachment>;
  /** Binds or clears optional Ghostty view callbacks for `handle(id)` without owning process lifetime. */
  bindView(id: string, binding: TerminalViewBinding | undefined): void;
  /** Taps raw output bytes written by one terminal session. Returns the unsubscribe function. */
  subscribeOutput(id: string, listener: (bytes: Uint8Array) => void): () => void;
  /** Asks the workbench to expand/unhide the terminal panel (e.g. when a dev server starts). */
  requestReveal(): void;
  /** Subscribes to reveal requests from tasks such as the dev server. */
  onRevealRequest(listener: () => void): () => void;
  /** Updates the tab title from OSC shell title sequences. */
  setShellTitle(id: string, title: string): void;
  /** Clears retained replay history for a session so future attachments do not replay cleared output. */
  clearHistory(id: string): void;
  /**
   * Stops every shell (including sessions already closed via `close()` whose disposal is still in
   * flight) and closes every tab. Later `create` calls open nothing.
   */
  shutdown(): Promise<void>;
}

interface AttachedViewSink {
  readonly onEvent: (event: TerminalStreamEvent) => void;
  readonly attachedAtOffset: number;
  /** Replay ring `clearGeneration` at attach; completions of units begun earlier are withheld. */
  readonly clearGeneration: number;
  awaitingSequenceGround: boolean;
}

interface SessionEntry {
  readonly id: string;
  readonly abort: AbortController;
  readonly replayRing: TerminalReplayRing;
  readonly views: Set<AttachedViewSink>;
  readonly boot: Promise<ManagedBrowserSession>;
  state: SessionState;
  toldSize: TerminalSize;
  closed: boolean;
  failureMessage?: string;
  /** Set once bash-web reports how the shell exited; `code` is null when it ended without a status. */
  exitStatus?: { readonly code: number | null };
  process?: TerminalProcess;
  viewBinding?: TerminalViewBinding;
  disposal?: Promise<void>;
}

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const NOOP_ATTACHMENT: TerminalAttachment = {
  write: () => {},
  writeBytes: () => {},
  resize: () => {},
  detach: () => {},
};

function wrapBrowserSession(
  browserSession: ManagedBrowserSession,
  onResize: (cols: number, rows: number) => void,
  onDispose: () => Promise<void>,
): TerminalProcess {
  return {
    get lastExit() {
      return browserSession.lastExit;
    },
    async submit(command) {
      await browserSession.submit(command);
      return browserSession.lastExit;
    },
    input: (data) => browserSession.input(data),
    interrupt: () => browserSession.interrupt(),
    isRunning: () => browserSession.running,
    resize: onResize,
    markRendered: () => browserSession.markRendered(),
    dispose: onDispose,
  };
}

function buildHandle(entry: SessionEntry, process: TerminalProcess): TerminalHandle {
  return {
    lines: () => entry.viewBinding?.lines() ?? [],
    size: () => ({
      screen: entry.viewBinding?.screenSize() ?? entry.toldSize,
      shell: entry.toldSize,
    }),
    focus: () => entry.viewBinding?.focus(),
    submit: (command) => process.submit(command),
    input: (data) => process.input(data),
    interrupt: () => process.interrupt(),
    isRunning: () => process.isRunning(),
    clear() {
      entry.replayRing.clear();
      entry.viewBinding?.clearScreen();
      process.input("\x0c");
    },
    getSelection: () => entry.viewBinding?.getSelection(),
    paste: (text) => entry.viewBinding?.paste(text),
    dispose: () => process.dispose(),
  };
}

/** The status bash-web reports after the `exited` state, once the shell's output is drained. */
function shellExitCode(boot: Promise<ManagedBrowserSession>): Promise<number | null> {
  return boot
    .then((session) => session.done)
    .then(
      (result) => result.code,
      () => null,
    );
}

function createViewSink(
  ring: TerminalReplayRing,
  onEvent: (event: TerminalStreamEvent) => void,
): AttachedViewSink {
  return {
    onEvent,
    attachedAtOffset: ring.bytesFed,
    clearGeneration: ring.clearGeneration,
    awaitingSequenceGround: !ring.inGround,
  };
}

function emitReplaySnapshot(ring: TerminalReplayRing, onEvent: (event: TerminalStreamEvent) => void): void {
  onEvent({ type: "ready" });
  for (const chunk of ring.snapshot()) {
    onEvent({ type: "replay", data: chunk });
  }
  onEvent({ type: "replay-complete" });
}

function applyGroundTransition(view: AttachedViewSink, transition: ReplayGroundTransition): void {
  view.awaitingSequenceGround = false;
  if (transition.completedSequence && transition.generation === view.clearGeneration) {
    view.onEvent({ type: "output", data: transition.completedSequence, sendReply: null });
  }
  if (transition.postBoundary.byteLength > 0) {
    view.onEvent({ type: "output", data: transition.postBoundary });
  }
}

function deliverOutputToView(
  view: AttachedViewSink,
  bytes: Uint8Array,
  feedResult: ReplayRingFeedResult,
): void {
  if (!view.awaitingSequenceGround) {
    view.onEvent({ type: "output", data: bytes });
    return;
  }
  const split = feedResult.preAttachEscSplit;
  if (split) {
    if (split.closedPrefix && split.closedPrefixGeneration === view.clearGeneration) {
      view.onEvent({ type: "output", data: split.closedPrefix, sendReply: null });
    }
    if (view.attachedAtOffset <= split.escOffset) {
      view.awaitingSequenceGround = false;
      view.onEvent({ type: "output", data: split.postEscLive });
      return;
    }
    if (split.afterEscTransition) {
      applyGroundTransition(view, split.afterEscTransition);
    }
    return;
  }
  if (feedResult.groundTransition) {
    applyGroundTransition(view, feedResult.groundTransition);
  }
}

export function createTerminalStore(options: TerminalStoreOptions): TerminalStore {
  const createSession: CreateBrowserSession =
    options.createSession ?? ((sessionOptions) => BrowserSession.create(sessionOptions));
  const tabs = createSubscribable<TerminalTabs>(NO_TABS);
  const states = createSubscribable<Readonly<Record<string, SessionState>>>({});
  const entries = new Map<string, SessionEntry>();
  const pendingDisposals = new Set<Promise<void>>();
  const processWaiters = new Map<string, Set<(result: TerminalProcessWaitResult) => void>>();
  const outputListeners = new Map<string, Set<(bytes: Uint8Array) => void>>();
  const revealListeners = new Set<() => void>();
  let revealPending = false;
  let counter = 0;
  let stopped = false;

  function resolveWaiters(id: string, result: TerminalProcessWaitResult): void {
    const waiters = processWaiters.get(id);
    if (!waiters) return;
    processWaiters.delete(id);
    for (const resolve of waiters) resolve(result);
  }

  function updateEntryState(entry: SessionEntry, next: SessionState): void {
    entry.state = next;
    if (entry.closed || !entries.has(entry.id)) return;
    states.set((current) => (current[entry.id] === next ? current : { ...current, [entry.id]: next }));
  }

  function trackDisposal(entry: SessionEntry): Promise<void> {
    if (entry.disposal) return entry.disposal;
    entry.abort.abort();
    const promise = entry.boot
      .then(
        (session) => session.dispose().catch(() => {}),
        () => {},
      )
      .finally(() => {
        pendingDisposals.delete(promise);
      });
    entry.disposal = promise;
    pendingDisposals.add(promise);
    return promise;
  }

  function handleOutput(entry: SessionEntry, bytes: Uint8Array): void {
    if (entry.closed || bytes.byteLength === 0) return;
    const feedResult = entry.replayRing.feed(bytes);
    const listeners = outputListeners.get(entry.id);
    if (listeners) {
      for (const listener of Array.from(listeners)) listener(bytes);
    }
    for (const view of Array.from(entry.views)) {
      deliverOutputToView(view, bytes, feedResult);
    }
  }

  function reportExit(entry: SessionEntry, exitCode: number | null): void {
    entry.exitStatus = { code: exitCode };
    if (entry.closed) return;
    for (const view of Array.from(entry.views)) {
      view.awaitingSequenceGround = false;
      view.onEvent({ type: "exit", exitCode });
    }
  }

  function handleSessionState(entry: SessionEntry, nextState: SessionState, detail?: string): void {
    if (entry.closed) return;
    if (nextState === "failed") {
      const message = detail ?? entry.failureMessage ?? "Terminal failed to start.";
      entry.failureMessage = message;
      entry.process = undefined;
      updateEntryState(entry, "failed");
      resolveWaiters(entry.id, { ok: false, reason: "failed", message });
      for (const view of Array.from(entry.views)) {
        view.awaitingSequenceGround = false;
        view.onEvent({ type: "error", message });
      }
      return;
    }
    if (nextState === "exited") {
      entry.process = undefined;
      void shellExitCode(entry.boot).then((exitCode) => reportExit(entry, exitCode));
      updateEntryState(entry, "exited");
      resolveWaiters(entry.id, { ok: false, reason: "exited" });
      return;
    }
    updateEntryState(entry, nextState);
  }

  function create(newOptions: NewTerminal = {}): string {
    if (stopped) return "";
    counter += 1;
    const id = `t${counter}`;
    const abort = new AbortController();
    const replayRing = new TerminalReplayRing();

    const entry: SessionEntry = {
      id,
      abort,
      replayRing,
      views: new Set(),
      boot: undefined as unknown as Promise<ManagedBrowserSession>,
      state: "starting",
      toldSize: { columns: DEFAULT_COLS, rows: DEFAULT_ROWS },
      closed: false,
    };

    const boot = createSession({
      runtime: options.runtime,
      wasmUrl: options.shell.wasmUrl,
      workerUrl: options.shell.workerUrl,
      cwd: options.shell.cwd,
      env: { ...options.shell.env },
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      signal: abort.signal,
      onOutput: (bytes) => handleOutput(entry, bytes),
      onState: (nextState, detail) => handleSessionState(entry, nextState, detail),
    });

    (entry as { boot: Promise<ManagedBrowserSession> }).boot = boot;
    entries.set(id, entry);
    tabs.set((state) => addTab(state, id, newOptions.title, newOptions.placement, newOptions.named));
    states.set((current) => ({ ...current, [id]: "starting" }));

    // Attach settlement handlers immediately so an unawaited boot rejection never escapes unhandled.
    void boot.then(
      (browserSession) => {
        if (entry.closed || stopped) {
          void trackDisposal(entry);
          return undefined;
        }
        const resize = (cols: number, rows: number): void => {
          if (cols === entry.toldSize.columns && rows === entry.toldSize.rows) return;
          entry.toldSize = { columns: cols, rows };
          browserSession.resize(cols, rows);
        };
        const proc = wrapBrowserSession(browserSession, resize, () => trackDisposal(entry));
        if (entry.state === "exited" || entry.state === "failed") return undefined;
        entry.process = proc;
        if (entry.state === "starting") updateEntryState(entry, "ready");
        resolveWaiters(id, { ok: true, process: proc });
        return undefined;
      },
      (error: unknown) => {
        if (entry.closed || abort.signal.aborted) return undefined;
        const message = error instanceof Error ? error.message : String(error);
        handleSessionState(entry, "failed", message);
        return undefined;
      },
    );

    return id;
  }

  function close(id: string): void {
    const entry = entries.get(id);
    if (entry) {
      entry.closed = true;
      entry.process = undefined;
      entry.viewBinding = undefined;
      entry.views.clear();
      entries.delete(id);
      void trackDisposal(entry);
    }
    resolveWaiters(id, { ok: false, reason: "closed" });
    outputListeners.delete(id);
    tabs.set((state) => closeTab(state, id));
    states.set(({ [id]: _closed, ...rest }) => rest);
  }

  function waitForProcess(id: string, signal?: AbortSignal): Promise<TerminalProcessWaitResult> {
    const entry = entries.get(id);
    if (!entry || entry.closed || stopped) {
      return Promise.resolve({ ok: false, reason: "closed" });
    }
    if (entry.process && entry.state !== "exited" && entry.state !== "failed") {
      return Promise.resolve({ ok: true, process: entry.process });
    }
    if (signal?.aborted) return Promise.resolve({ ok: false, reason: "aborted" });
    if (entry.state === "failed") {
      return Promise.resolve({ ok: false, reason: "failed", message: entry.failureMessage });
    }
    if (entry.state === "exited") {
      return Promise.resolve({ ok: false, reason: "exited" });
    }
    return new Promise<TerminalProcessWaitResult>((resolve) => {
      const finish = (result: TerminalProcessWaitResult): void => {
        signal?.removeEventListener("abort", onAbort);
        const set = processWaiters.get(id);
        set?.delete(finish);
        if (set && set.size === 0) processWaiters.delete(id);
        resolve(result);
      };
      const onAbort = (): void => finish({ ok: false, reason: "aborted" });
      let set = processWaiters.get(id);
      if (!set) {
        set = new Set();
        processWaiters.set(id, set);
      }
      set.add(finish);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Replays an exited terminal at once. Until bash-web reports the exit status (it waits for
   * worker cleanup), the view stays attached for trailing output and the status; detaching,
   * aborting or closing the tab drops it.
   */
  function attachExited(entry: SessionEntry, { signal, onEvent }: AttachViewOptions): TerminalAttachment {
    emitReplaySnapshot(entry.replayRing, onEvent);
    if (entry.exitStatus || entry.state !== "exited") {
      onEvent({ type: "exit", exitCode: entry.exitStatus?.code ?? null });
      return NOOP_ATTACHMENT;
    }
    const sink = createViewSink(entry.replayRing, onEvent);
    entry.views.add(sink);
    const detach = (): void => void entry.views.delete(sink);
    signal.addEventListener("abort", detach, { once: true });
    return { ...NOOP_ATTACHMENT, detach };
  }

  async function attachView(id: string, attachOptions: AttachViewOptions): Promise<TerminalAttachment> {
    const entry = entries.get(id);
    if (!entry || entry.closed || attachOptions.signal.aborted) return NOOP_ATTACHMENT;

    if (entry.state === "starting") {
      await waitForProcess(id, attachOptions.signal);
    }
    if (entry.closed || attachOptions.signal.aborted || !entries.has(id)) {
      return NOOP_ATTACHMENT;
    }

    const { initialSize, onEvent } = attachOptions;
    if (entry.state === "failed") {
      emitReplaySnapshot(entry.replayRing, onEvent);
      onEvent({ type: "error", message: entry.failureMessage ?? "Terminal failed to start." });
      return NOOP_ATTACHMENT;
    }
    if (entry.state === "exited" || !entry.process) return attachExited(entry, attachOptions);

    const proc = entry.process;
    proc.resize(initialSize.cols, initialSize.rows);
    emitReplaySnapshot(entry.replayRing, onEvent);

    const sink = createViewSink(entry.replayRing, onEvent);
    entry.views.add(sink);

    return {
      write(data) {
        proc.input(data);
      },
      writeBytes(bytes) {
        proc.input(bytes);
      },
      resize(cols, rows) {
        proc.resize(cols, rows);
      },
      markRendered() {
        proc.markRendered();
      },
      detach() {
        entry.views.delete(sink);
        if (entry.views.size === 0) entry.viewBinding = undefined;
      },
    };
  }

  return {
    tabs,
    states,
    stateOf: (id) => states.getSnapshot()[id] ?? "starting",
    create,
    close,
    rename: (id, title) => tabs.set((state) => renameTab(state, id, title)),
    select: (id) => tabs.set((state) => selectTab(state, id)),
    cycle: (direction) => tabs.set((state) => cycleTab(state, direction)),
    toggleSplit() {
      if (tabs.getSnapshot().split) tabs.set(unsplit);
      else create({ placement: "split" });
    },
    process: (id) => entries.get(id)?.process,
    waitForProcess,
    handle(id) {
      const entry = entries.get(id);
      if (!entry?.process) return undefined;
      return buildHandle(entry, entry.process);
    },
    attachView,
    bindView(id, binding) {
      const entry = entries.get(id);
      if (!entry || entry.closed) return;
      entry.viewBinding = binding;
    },
    subscribeOutput(id, listener) {
      let set = outputListeners.get(id);
      if (!set) {
        set = new Set();
        outputListeners.set(id, set);
      }
      set.add(listener);
      return () => {
        const current = outputListeners.get(id);
        current?.delete(listener);
        if (current && current.size === 0) outputListeners.delete(id);
      };
    },
    requestReveal() {
      revealPending = revealListeners.size === 0;
      for (const listener of Array.from(revealListeners)) listener();
    },
    onRevealRequest(listener) {
      revealListeners.add(listener);
      if (revealPending) {
        revealPending = false;
        listener();
      }
      return () => revealListeners.delete(listener);
    },
    setShellTitle: (id, title) => tabs.set((state) => shellTitle(state, id, title)),
    clearHistory(id) {
      entries.get(id)?.replayRing.clear();
    },
    async shutdown() {
      stopped = true;
      const activeDisposals: Promise<void>[] = [];
      for (const entry of Array.from(entries.values())) {
        entry.closed = true;
        entry.process = undefined;
        entry.viewBinding = undefined;
        entry.views.clear();
        activeDisposals.push(trackDisposal(entry));
      }
      for (const id of Array.from(processWaiters.keys())) {
        resolveWaiters(id, { ok: false, reason: "closed" });
      }
      entries.clear();
      outputListeners.clear();
      tabs.set(NO_TABS);
      states.set({});
      await Promise.allSettled(activeDisposals.concat(Array.from(pendingDisposals)));
    },
  };
}
