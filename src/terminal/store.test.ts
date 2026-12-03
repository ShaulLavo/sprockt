import { describe, expect, test } from "bun:test";
import type { SessionOptions } from "bash-web/session";
import type { TerminalStreamEvent } from "@shaulavo/workbench/core";
import type { Runtime } from "@waffle-os/runtime";
import { MAX_REPLAY_BYTES } from "./replay-ring";
import { createTerminalStore, type ManagedBrowserSession } from "./store";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const FAKE_RUNTIME = {} as unknown as Runtime;
const FAKE_SHELL = {
  wasmUrl: new URL("http://localhost/shell.wasm"),
  workerUrl: new URL("http://localhost/shell.worker.js"),
  cwd: "/workspace",
  env: {},
};

interface FakeSessionDriver {
  readonly options: SessionOptions;
  readonly session: ManagedBrowserSession;
  readonly inputs: string[];
  disposed: boolean;
  resolveBoot(): void;
  rejectBoot(error: Error): void;
  emitOutput(text: string): void;
  emitBytes(bytes: Uint8Array): void;
  emitState(state: "starting" | "ready" | "running" | "exited" | "failed", detail?: string): void;
  /** Exits the shell the way bash-web does: the `exited` state first, then `done` with the status. */
  exit(code: number): void;
  /** Settles `done` alone, as bash-web does once worker cleanup finishes after `exited`. */
  finishCleanup(code: number): void;
  /** Ends the shell without a status: `exited`, then `done` rejects. */
  exitWithoutStatus(error: Error): void;
}

function createFakeSessionHarness() {
  const drivers: FakeSessionDriver[] = [];

  function createSession(options: SessionOptions): Promise<ManagedBrowserSession> {
    const boot = Promise.withResolvers<ManagedBrowserSession>();
    const done = Promise.withResolvers<{ readonly code: number }>();
    const inputs: string[] = [];
    let disposed = false;
    const session: ManagedBrowserSession = {
      lastExit: 0,
      running: false,
      done: done.promise,
      submit: async () => {},
      input(data) {
        inputs.push(typeof data === "string" ? data : decoder.decode(data));
      },
      interrupt: () => {},
      resize: () => {},
      markRendered: () => {},
      dispose: async () => {
        disposed = true;
      },
    };
    const driver: FakeSessionDriver = {
      options,
      session,
      inputs,
      get disposed() {
        return disposed;
      },
      set disposed(next: boolean) {
        disposed = next;
      },
      resolveBoot: () => boot.resolve(session),
      rejectBoot: (error: Error) => boot.reject(error),
      emitOutput: (text: string) => options.onOutput?.(encoder.encode(text)),
      emitBytes: (bytes: Uint8Array) => options.onOutput?.(bytes),
      emitState: (state, detail) => options.onState?.(state, detail),
      exit(code) {
        options.onState?.("exited");
        done.resolve({ code });
      },
      finishCleanup: (code) => done.resolve({ code }),
      exitWithoutStatus(error) {
        options.onState?.("exited");
        done.reject(error);
      },
    };
    drivers.push(driver);
    return boot.promise;
  }

  return { drivers, createSession };
}

/** Lets every queued promise reaction run. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function eventDataText(event: TerminalStreamEvent): string {
  if (event.type !== "replay" && event.type !== "output") return "";
  return typeof event.data === "string" ? event.data : decoder.decode(event.data);
}

describe("createTerminalStore", () => {
  test("pins named tabs against shell OSC title updates", () => {
    const harness = createFakeSessionHarness();
    const store = createTerminalStore({
      runtime: FAKE_RUNTIME,
      shell: FAKE_SHELL,
      createSession: harness.createSession,
    });
    const id = store.create({ title: "dev", named: true });
    store.setShellTitle(id, "bun run dev");
    expect(store.tabs.getSnapshot().tabs.find((tab) => tab.id === id)?.title).toBe("dev");
  });

  test("waitForProcess resolves on boot and settles on close, abort, exit, or startup failure", async () => {
    const harness = createFakeSessionHarness();
    const store = createTerminalStore({
      runtime: FAKE_RUNTIME,
      shell: FAKE_SHELL,
      createSession: harness.createSession,
    });

    const first = store.create({ title: "dev", named: true });
    const pending = store.waitForProcess(first);
    harness.drivers[0]!.resolveBoot();
    const firstResult = await pending;
    expect(firstResult.ok).toBe(true);
    expect(store.process(first)).toBeDefined();

    // Exiting clears the live process so a subsequent wait reports exited.
    harness.drivers[0]!.emitState("exited");
    expect(store.process(first)).toBeUndefined();
    expect(await store.waitForProcess(first)).toEqual({ ok: false, reason: "exited" });

    const second = store.create();
    const closing = store.waitForProcess(second);
    store.close(second);
    expect(await closing).toEqual({ ok: false, reason: "closed" });

    const third = store.create();
    const controller = new AbortController();
    const aborted = store.waitForProcess(third, controller.signal);
    controller.abort();
    expect(await aborted).toEqual({ ok: false, reason: "aborted" });

    const fourth = store.create({ title: "dev", named: true });
    const failing = store.waitForProcess(fourth);
    harness.drivers[3]!.rejectBoot(new Error("Shell WASM failed"));
    expect(await failing).toEqual({ ok: false, reason: "failed", message: "Shell WASM failed" });
    expect(await store.waitForProcess(fourth)).toEqual({
      ok: false,
      reason: "failed",
      message: "Shell WASM failed",
    });
  });

  test("delivers output taps, reveal requests, and joins pending disposals on shutdown", async () => {
    const disposeGate = Promise.withResolvers<void>();
    let disposeDone = false;
    const harness = createFakeSessionHarness();
    const store = createTerminalStore({
      runtime: FAKE_RUNTIME,
      shell: FAKE_SHELL,
      createSession(opts) {
        const promise = harness.createSession(opts);
        const driver = harness.drivers.at(-1)!;
        driver.session.dispose = async () => {
          await disposeGate.promise;
          disposeDone = true;
        };
        return promise;
      },
    });
    const id = store.create({ title: "dev", named: true });
    harness.drivers[0]!.resolveBoot();
    await store.waitForProcess(id);

    const chunks: string[] = [];
    const stopOut = store.subscribeOutput(id, (bytes) => chunks.push(decoder.decode(bytes)));
    harness.drivers[0]!.emitOutput("ready on :3000");
    stopOut();
    harness.drivers[0]!.emitOutput("ignored");
    expect(chunks).toEqual(["ready on :3000"]);

    let reveals = 0;
    const stopReveal = store.onRevealRequest(() => {
      reveals += 1;
    });
    store.requestReveal();
    stopReveal();
    store.requestReveal();
    expect(reveals).toBe(1);

    // Close starts async disposal; shutdown() must wait for that in-flight disposal.
    store.close(id);
    let shutdownSettled = false;
    const shutdownPromise = (async () => {
      await store.shutdown();
      shutdownSettled = true;
    })();
    await Promise.resolve();
    expect(shutdownSettled).toBe(false);
    disposeGate.resolve();
    await shutdownPromise;
    expect(disposeDone).toBe(true);
    expect(shutdownSettled).toBe(true);
  });

  test("mid-sequence live attach holds split CSI mode and DSR until Ground without stray text or replies", async () => {
    const harness = createFakeSessionHarness();
    const store = createTerminalStore({
      runtime: FAKE_RUNTIME,
      shell: FAKE_SHELL,
      createSession: harness.createSession,
    });

    // Case 1: split bracketed-paste mode (\x1b[?2004 + hHELLO)
    const id1 = store.create();
    harness.drivers[0]!.resolveBoot();
    await store.waitForProcess(id1);
    harness.drivers[0]!.emitOutput("BEFORE\x1b[?2004");

    const events1: TerminalStreamEvent[] = [];
    const controller1 = new AbortController();
    await store.attachView(id1, {
      initialSize: { cols: 80, rows: 24 },
      signal: controller1.signal,
      onEvent: (event) => events1.push(event),
    });
    expect(events1.map((e) => e.type)).toEqual(["ready", "replay", "replay-complete"]);
    expect(eventDataText(events1[1]!)).toBe("BEFORE");

    harness.drivers[0]!.emitOutput("hHELLO");
    expect(events1.slice(3)).toEqual([
      { type: "output", data: encoder.encode("\x1b[?2004h"), sendReply: null },
      { type: "output", data: encoder.encode("HELLO") },
    ]);
    controller1.abort();

    // Case 2: split DSR query (\x1b[6 + nHELLO) — completed DSR delivered with sendReply: null
    const id2 = store.create();
    harness.drivers[1]!.resolveBoot();
    await store.waitForProcess(id2);
    harness.drivers[1]!.emitOutput("\x1b[6");

    const events2: TerminalStreamEvent[] = [];
    const controller2 = new AbortController();
    await store.attachView(id2, {
      initialSize: { cols: 80, rows: 24 },
      signal: controller2.signal,
      onEvent: (event) => events2.push(event),
    });
    expect(events2.map((e) => e.type)).toEqual(["ready", "replay-complete"]);

    harness.drivers[1]!.emitOutput("nHELLO");
    expect(events2.slice(2)).toEqual([
      { type: "output", data: encoder.encode("\x1b[6n"), sendReply: null },
      { type: "output", data: encoder.encode("HELLO") },
    ]);
    controller2.abort();
  });

  test("drops >64 KiB OSC overflow before and after BEL across live, exited, and failed sessions", async () => {
    const harness = createFakeSessionHarness();
    const store = createTerminalStore({
      runtime: FAKE_RUNTIME,
      shell: FAKE_SHELL,
      createSession: harness.createSession,
    });
    const hugeOscPayload = "A".repeat(300 * 1024);

    // Live session: attach BEFORE BEL, then receive BEL + HELLO, then attach a second view AFTER BEL
    const liveId = store.create();
    harness.drivers[0]!.resolveBoot();
    await store.waitForProcess(liveId);
    harness.drivers[0]!.emitOutput(`\x1b]0;${hugeOscPayload}`);

    const beforeBelEvents: TerminalStreamEvent[] = [];
    const beforeBelAbort = new AbortController();
    await store.attachView(liveId, {
      initialSize: { cols: 80, rows: 24 },
      signal: beforeBelAbort.signal,
      onEvent: (event) => beforeBelEvents.push(event),
    });
    expect(beforeBelEvents.map((e) => e.type)).toEqual(["ready", "replay-complete"]);

    harness.drivers[0]!.emitOutput("\x07HELLO");
    expect(beforeBelEvents.slice(2)).toEqual([{ type: "output", data: encoder.encode("HELLO") }]);
    beforeBelAbort.abort();

    const afterBelEvents: TerminalStreamEvent[] = [];
    const afterBelAbort = new AbortController();
    await store.attachView(liveId, {
      initialSize: { cols: 80, rows: 24 },
      signal: afterBelAbort.signal,
      onEvent: (event) => afterBelEvents.push(event),
    });
    expect(afterBelEvents.map((e) => e.type)).toEqual(["ready", "replay", "replay-complete"]);
    expect(eventDataText(afterBelEvents[1]!)).toBe("HELLO");
    afterBelAbort.abort();

    // Exited session after BEL + HELLO
    const exitedId = store.create();
    harness.drivers[1]!.resolveBoot();
    await store.waitForProcess(exitedId);
    harness.drivers[1]!.emitOutput(`\x1b]0;${hugeOscPayload}\x07HELLO`);
    harness.drivers[1]!.exit(0);

    const exitedEvents: TerminalStreamEvent[] = [];
    const exitedAbort = new AbortController();
    await store.attachView(exitedId, {
      initialSize: { cols: 80, rows: 24 },
      signal: exitedAbort.signal,
      onEvent: (event) => exitedEvents.push(event),
    });
    await settle();
    expect(exitedEvents.map((e) => e.type)).toEqual(["ready", "replay", "replay-complete", "exit"]);
    expect(eventDataText(exitedEvents[1]!)).toBe("HELLO");
    exitedAbort.abort();

    // Failed session with oversized OSC emitted before failure
    const failedId = store.create();
    harness.drivers[2]!.emitOutput(`\x1b]0;${hugeOscPayload}\x07HELLO`);
    harness.drivers[2]!.rejectBoot(new Error("boot failed"));
    await store.waitForProcess(failedId);

    const failedEvents: TerminalStreamEvent[] = [];
    const failedAbort = new AbortController();
    await store.attachView(failedId, {
      initialSize: { cols: 80, rows: 24 },
      signal: failedAbort.signal,
      onEvent: (event) => failedEvents.push(event),
    });
    expect(failedEvents.map((e) => e.type)).toEqual(["ready", "replay", "replay-complete", "error"]);
    expect(eventDataText(failedEvents[1]!)).toBe("HELLO");
    failedAbort.abort();
  });

  test("256 KiB ring eviction drops whole escape sequences so replay always starts at Ground", async () => {
    const harness = createFakeSessionHarness();
    const store = createTerminalStore({
      runtime: FAKE_RUNTIME,
      shell: FAKE_SHELL,
      createSession: harness.createSession,
    });
    const id = store.create();
    harness.drivers[0]!.resolveBoot();
    await store.waitForProcess(id);

    const oscSequence = `\x1b]0;${"X".repeat(30 * 1024)}\x07`;
    const filler = "Y".repeat(MAX_REPLAY_BYTES - 10 * 1024);
    harness.drivers[0]!.emitOutput(oscSequence);
    harness.drivers[0]!.emitOutput(filler);
    harness.drivers[0]!.emitOutput("TAIL");

    const events: TerminalStreamEvent[] = [];
    const abort = new AbortController();
    await store.attachView(id, {
      initialSize: { cols: 80, rows: 24 },
      signal: abort.signal,
      onEvent: (event) => events.push(event),
    });
    const replayed = events
      .filter((event) => event.type === "replay")
      .map(eventDataText)
      .join("");
    expect(replayed.includes("X")).toBe(false);
    expect(replayed.endsWith("TAIL")).toBe(true);
    expect(replayed.length).toBeLessThanOrEqual(MAX_REPLAY_BYTES);
    abort.abort();
  });

  test("a sequence pending at clear completes only for views attached before the clear", async () => {
    const harness = createFakeSessionHarness();
    const store = createTerminalStore({
      runtime: FAKE_RUNTIME,
      shell: FAKE_SHELL,
      createSession: harness.createSession,
    });
    const id = store.create();
    harness.drivers[0]!.resolveBoot();
    await store.waitForProcess(id);
    harness.drivers[0]!.emitOutput("\x1b]0;secret");

    const attach = async () => {
      const events: TerminalStreamEvent[] = [];
      await store.attachView(id, {
        initialSize: { cols: 80, rows: 24 },
        signal: new AbortController().signal,
        onEvent: (event) => events.push(event),
      });
      return events;
    };
    const before = await attach();
    store.clearHistory(id);
    const after = await attach();
    harness.drivers[0]!.emitOutput("\x07next");

    expect(before.slice(2)).toEqual([
      { type: "output", data: encoder.encode("\x1b]0;secret\x07"), sendReply: null },
      { type: "output", data: encoder.encode("next") },
    ]);
    expect(after.slice(2)).toEqual([{ type: "output", data: encoder.encode("next") }]);
  });

  test("reports the shell's real exit status to live, waiting and late views", async () => {
    const harness = createFakeSessionHarness();
    const store = createTerminalStore({
      runtime: FAKE_RUNTIME,
      shell: FAKE_SHELL,
      createSession: harness.createSession,
    });
    const attach = async (id: string): Promise<TerminalStreamEvent[]> => {
      const events: TerminalStreamEvent[] = [];
      await store.attachView(id, {
        initialSize: { cols: 80, rows: 24 },
        signal: new AbortController().signal,
        onEvent: (event) => events.push(event),
      });
      return events;
    };

    const id = store.create();
    harness.drivers[0]!.resolveBoot();
    await store.waitForProcess(id);
    const live = await attach(id);
    harness.drivers[0]!.emitOutput("bye");
    harness.drivers[0]!.exit(3);
    const lateDuringExit = attach(id);
    await settle();
    expect(live.at(-1)).toEqual({ type: "exit", exitCode: 3 });
    expect(live.filter((event) => event.type === "exit")).toHaveLength(1);
    expect((await lateDuringExit).at(-1)).toEqual({ type: "exit", exitCode: 3 });
    expect((await attach(id)).at(-1)).toEqual({ type: "exit", exitCode: 3 });

    // A shell that ends without a status still reports its exit, with no code.
    const lost = store.create();
    harness.drivers[1]!.resolveBoot();
    await store.waitForProcess(lost);
    const lostView = await attach(lost);
    harness.drivers[1]!.exitWithoutStatus(new Error("worker lost"));
    await settle();
    expect(lostView.at(-1)).toEqual({ type: "exit", exitCode: null });
    expect((await attach(lost)).at(-1)).toEqual({ type: "exit", exitCode: null });
  });

  test("a view attached from the exited notification still gets the real status", async () => {
    const harness = createFakeSessionHarness();
    const store = createTerminalStore({
      runtime: FAKE_RUNTIME,
      shell: FAKE_SHELL,
      createSession: harness.createSession,
    });
    const id = store.create();
    harness.drivers[0]!.resolveBoot();
    await store.waitForProcess(id);

    const events: TerminalStreamEvent[] = [];
    let attached: Promise<unknown> | undefined;
    store.states.subscribe(() => {
      if (attached || store.stateOf(id) !== "exited") return;
      attached = store.attachView(id, {
        initialSize: { cols: 80, rows: 24 },
        signal: new AbortController().signal,
        onEvent: (event) => events.push(event),
      });
    });
    harness.drivers[0]!.exit(3);
    await attached;
    await settle();
    expect(events.filter((event) => event.type === "exit")).toEqual([{ type: "exit", exitCode: 3 }]);
  });

  test("an exited terminal replays at once and sends its status later, unless the view or tab is gone", async () => {
    const harness = createFakeSessionHarness();
    const store = createTerminalStore({
      runtime: FAKE_RUNTIME,
      shell: FAKE_SHELL,
      createSession: harness.createSession,
    });
    const id = store.create();
    harness.drivers[0]!.resolveBoot();
    await store.waitForProcess(id);
    harness.drivers[0]!.emitOutput("scrollback");
    // The shell has exited, but bash-web's cleanup (and so `done`) has not finished.
    harness.drivers[0]!.emitState("exited");

    const attach = (signal: AbortSignal) => {
      const events: TerminalStreamEvent[] = [];
      const attachment = store.attachView(id, {
        initialSize: { cols: 80, rows: 24 },
        signal,
        onEvent: (event) => events.push(event),
      });
      return { events, attachment };
    };
    const kept = attach(new AbortController().signal);
    const abort = new AbortController();
    const aborted = attach(abort.signal);
    const detached = attach(new AbortController().signal);
    await Promise.all([kept.attachment, aborted.attachment, detached.attachment]);
    for (const view of [kept, aborted, detached]) {
      expect(view.events.map((event) => event.type)).toEqual(["ready", "replay", "replay-complete"]);
      expect(eventDataText(view.events[1]!)).toBe("scrollback");
    }

    abort.abort();
    (await detached.attachment).detach();
    harness.drivers[0]!.emitOutput("trailing");
    harness.drivers[0]!.finishCleanup(3);
    await settle();
    expect(kept.events.slice(3)).toEqual([
      { type: "output", data: encoder.encode("trailing") },
      { type: "exit", exitCode: 3 },
    ]);
    expect(aborted.events).toHaveLength(3);
    expect(detached.events).toHaveLength(3);

    // Closing the tab drops a view still waiting for the status.
    const closing = store.create();
    harness.drivers[1]!.resolveBoot();
    await store.waitForProcess(closing);
    harness.drivers[1]!.emitState("exited");
    const waiting: TerminalStreamEvent[] = [];
    await store.attachView(closing, {
      initialSize: { cols: 80, rows: 24 },
      signal: new AbortController().signal,
      onEvent: (event) => waiting.push(event),
    });
    expect(waiting.map((event) => event.type)).toEqual(["ready", "replay-complete"]);
    store.close(closing);
    harness.drivers[1]!.finishCleanup(0);
    await settle();
    expect(waiting).toHaveLength(2);
  });

  test("holds split UTF-8 across attach and preserves CSI after oversized OSC", async () => {
    const harness = createFakeSessionHarness();
    const store = createTerminalStore({
      runtime: FAKE_RUNTIME,
      shell: FAKE_SHELL,
      createSession: harness.createSession,
    });

    // Mid-UTF-8 attach: lead byte arrives before attach, continuation + "!" after attach.
    const utf8Id = store.create();
    harness.drivers[0]!.resolveBoot();
    await store.waitForProcess(utf8Id);
    const euroBang = encoder.encode("é!");
    harness.drivers[0]!.emitBytes(Uint8Array.from([0x41, euroBang[0]!]));

    const utf8Events: TerminalStreamEvent[] = [];
    const utf8Abort = new AbortController();
    await store.attachView(utf8Id, {
      initialSize: { cols: 80, rows: 24 },
      signal: utf8Abort.signal,
      onEvent: (event) => utf8Events.push(event),
    });
    expect(utf8Events.map((e) => e.type)).toEqual(["ready", "replay", "replay-complete"]);
    expect(eventDataText(utf8Events[1]!)).toBe("A");

    harness.drivers[0]!.emitBytes(euroBang.subarray(1));
    expect(utf8Events.slice(3)).toEqual([
      { type: "output", data: encoder.encode("é"), sendReply: null },
      { type: "output", data: encoder.encode("!") },
    ]);

    utf8Abort.abort();

    // Oversized OSC cancelled by ESC [ ? 2004 h HELLO delivers the CSI + HELLO intact.
    const oscId = store.create();
    harness.drivers[1]!.resolveBoot();
    await store.waitForProcess(oscId);
    harness.drivers[1]!.emitOutput(`\x1b]0;${"a".repeat(64 * 1024)}`);

    const oscEvents: TerminalStreamEvent[] = [];
    const oscAbort = new AbortController();
    await store.attachView(oscId, {
      initialSize: { cols: 80, rows: 24 },
      signal: oscAbort.signal,
      onEvent: (event) => oscEvents.push(event),
    });
    expect(oscEvents.map((e) => e.type)).toEqual(["ready", "replay-complete"]);

    harness.drivers[1]!.emitOutput("\x1b[?2004hHELLO");
    expect(oscEvents.slice(2)).toEqual([{ type: "output", data: encoder.encode("\x1b[?2004hHELLO") }]);
    oscAbort.abort();

    // Bounded OSC title and C0 newline inside a cancelled CSI survive for waiting and late views.
    const boundedId = store.create();
    harness.drivers[2]!.resolveBoot();
    await store.waitForProcess(boundedId);
    harness.drivers[2]!.emitOutput("HOME\x1b[");

    const waitingEvents: TerminalStreamEvent[] = [];
    const waitingAbort = new AbortController();
    await store.attachView(boundedId, {
      initialSize: { cols: 80, rows: 24 },
      signal: waitingAbort.signal,
      onEvent: (event) => waitingEvents.push(event),
    });
    harness.drivers[2]!.emitOutput("\n\x1b[?2004hHELLO");
    expect(waitingEvents.slice(3)).toEqual([
      { type: "output", data: encoder.encode("\x1b[\n\x18"), sendReply: null },
      { type: "output", data: encoder.encode("\x1b[?2004hHELLO") },
    ]);
    waitingAbort.abort();

    // A new DSR query cancelling a historical OSC starts after attachment and keeps live replies.
    const dsrAfterOscId = store.create();
    harness.drivers[3]!.resolveBoot();
    await store.waitForProcess(dsrAfterOscId);
    harness.drivers[3]!.emitOutput("\x1b]0;Paint");

    const dsrEvents: TerminalStreamEvent[] = [];
    const dsrAbort = new AbortController();
    await store.attachView(dsrAfterOscId, {
      initialSize: { cols: 80, rows: 24 },
      signal: dsrAbort.signal,
      onEvent: (event) => dsrEvents.push(event),
    });
    harness.drivers[3]!.emitOutput("\x1b[6n");
    expect(dsrEvents.slice(2)).toEqual([
      { type: "output", data: encoder.encode("\x1b]0;Paint\x1b\\"), sendReply: null },
      { type: "output", data: encoder.encode("\x1b[6n") },
    ]);
    dsrAbort.abort();

    // clearHistory empties retained replay so reattaching never resurrects cleared scrollback.
    store.clearHistory(boundedId);
    const clearedEvents: TerminalStreamEvent[] = [];
    const clearedAbort = new AbortController();
    await store.attachView(boundedId, {
      initialSize: { cols: 80, rows: 24 },
      signal: clearedAbort.signal,
      onEvent: (event) => clearedEvents.push(event),
    });
    expect(clearedEvents.map((e) => e.type)).toEqual(["ready", "replay-complete"]);
    clearedAbort.abort();
  });

  test("suppresses DSR reply when cancelling ESC predates attach and forwards it when ESC follows attach", async () => {
    const harness = createFakeSessionHarness();
    const store = createTerminalStore({
      runtime: FAKE_RUNTIME,
      shell: FAKE_SHELL,
      createSession: harness.createSession,
    });

    // Case 1: "\x1b]0;Paint\x1b" -> attach -> "[6n" (cancelling ESC predates attach -> suppress reply).
    const preEscId = store.create();
    harness.drivers[0]!.resolveBoot();
    await store.waitForProcess(preEscId);
    harness.drivers[0]!.emitOutput("\x1b]0;Paint\x1b");

    const preEscEvents: TerminalStreamEvent[] = [];
    const preEscAbort = new AbortController();
    await store.attachView(preEscId, {
      initialSize: { cols: 80, rows: 24 },
      signal: preEscAbort.signal,
      onEvent: (event) => preEscEvents.push(event),
    });
    expect(preEscEvents.map((e) => e.type)).toEqual(["ready", "replay-complete"]);

    harness.drivers[0]!.emitOutput("[6n");
    expect(preEscEvents.slice(2)).toEqual([
      { type: "output", data: encoder.encode("\x1b]0;Paint\x1b\\"), sendReply: null },
      { type: "output", data: encoder.encode("\x1b[6n"), sendReply: null },
    ]);
    preEscAbort.abort();

    // Case 2: Both attachment points around an isolated ESC with split "[6" + "nHELLO":
    //   View A attaches BEFORE "\x1b" -> restores Paint suppressed, receives "\x1b[6" + "nHELLO" live.
    //   View B attaches AFTER "\x1b"  -> restores Paint suppressed, receives "\x1b[6n" suppressed + "HELLO" live.
    const isolatedId = store.create();
    harness.drivers[1]!.resolveBoot();
    await store.waitForProcess(isolatedId);
    harness.drivers[1]!.emitOutput("\x1b]0;Paint");

    const beforeEvents: TerminalStreamEvent[] = [];
    const beforeAbort = new AbortController();
    await store.attachView(isolatedId, {
      initialSize: { cols: 80, rows: 24 },
      signal: beforeAbort.signal,
      onEvent: (event) => beforeEvents.push(event),
    });

    harness.drivers[1]!.emitOutput("\x1b");

    const afterEvents: TerminalStreamEvent[] = [];
    const afterAbort = new AbortController();
    await store.attachView(isolatedId, {
      initialSize: { cols: 80, rows: 24 },
      signal: afterAbort.signal,
      onEvent: (event) => afterEvents.push(event),
    });

    harness.drivers[1]!.emitOutput("[6");
    expect(beforeEvents.slice(2)).toEqual([
      { type: "output", data: encoder.encode("\x1b]0;Paint\x1b\\"), sendReply: null },
      { type: "output", data: encoder.encode("\x1b[6") },
    ]);
    expect(afterEvents.slice(2)).toEqual([
      { type: "output", data: encoder.encode("\x1b]0;Paint\x1b\\"), sendReply: null },
    ]);

    harness.drivers[1]!.emitOutput("nHELLO");
    expect(beforeEvents.slice(4)).toEqual([{ type: "output", data: encoder.encode("nHELLO") }]);
    expect(afterEvents.slice(3)).toEqual([
      { type: "output", data: encoder.encode("\x1b[6n"), sendReply: null },
      { type: "output", data: encoder.encode("HELLO") },
    ]);

    beforeAbort.abort();
    afterAbort.abort();

    // Case 3: "\x1b]0;Paint\x1b" -> attach -> "\x1b[6n" (second ESC starts after attach -> live reply).
    const doubleEscId = store.create();
    harness.drivers[2]!.resolveBoot();
    await store.waitForProcess(doubleEscId);
    harness.drivers[2]!.emitOutput("\x1b]0;Paint\x1b");

    const doubleEscEvents: TerminalStreamEvent[] = [];
    const doubleEscAbort = new AbortController();
    await store.attachView(doubleEscId, {
      initialSize: { cols: 80, rows: 24 },
      signal: doubleEscAbort.signal,
      onEvent: (event) => doubleEscEvents.push(event),
    });
    harness.drivers[2]!.emitOutput("\x1b[6n");
    expect(doubleEscEvents.slice(2)).toEqual([
      { type: "output", data: encoder.encode("\x1b]0;Paint\x1b\\"), sendReply: null },
      { type: "output", data: encoder.encode("\x1b\x18"), sendReply: null },
      { type: "output", data: encoder.encode("\x1b[6n") },
    ]);
    doubleEscAbort.abort();
  });
});
