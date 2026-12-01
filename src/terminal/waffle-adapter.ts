// Adapts Sprockt's Waffle + bash-web TerminalStore and CSS light-dark() tokens onto
// @shaulavo/workbench/core's TerminalAdapter and @shaulavo/workbench/terminal's TerminalThemeInput.
import { BrowserSession } from "bash-web/session";
import {
  type Subscribable,
  type TerminalAdapter,
  type TerminalAttachment,
  type TerminalSessionInfo,
  type TerminalSessionStatus,
} from "@shaulavo/workbench/core";
import type { TerminalThemeInput } from "@shaulavo/workbench/terminal";
import { parseCssColor, type RgbColor } from "@shaulavo/workbench/tokens";
import type { Terminal } from "ghostty-webgpu";
import { PROJECT_ROOT, projectRelative } from "../workspace/paths";
import type { WorkspaceSession } from "../workspace/session";
import type { SessionState, TerminalHandle, TerminalSize } from "./session";

const ANSI_TOKENS = [
  "--ansi-black",
  "--ansi-red",
  "--ansi-green",
  "--ansi-yellow",
  "--ansi-blue",
  "--ansi-magenta",
  "--ansi-cyan",
  "--ansi-white",
  "--ansi-bright-black",
  "--ansi-bright-red",
  "--ansi-bright-green",
  "--ansi-bright-yellow",
  "--ansi-bright-blue",
  "--ansi-bright-magenta",
  "--ansi-bright-cyan",
  "--ansi-bright-white",
] as const;

const FONT_FAMILY =
  '"JetBrains Mono Variable", "JetBrains Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace';
const FALLBACK_BLACK: RgbColor = { r: 0, g: 0, b: 0 };

function combineSubscribables<TLeft, TRight, TOut>(
  left: Subscribable<TLeft>,
  right: Subscribable<TRight>,
  project: (a: TLeft, b: TRight) => TOut,
  equals: (a: TOut, b: TOut) => boolean = Object.is,
): Subscribable<TOut> {
  let lastLeft = left.getSnapshot();
  let lastRight = right.getSnapshot();
  let snapshot = project(lastLeft, lastRight);
  let lastNotified = snapshot;
  const listeners = new Set<() => void>();
  let stopLeft: (() => void) | undefined;
  let stopRight: (() => void) | undefined;

  const recompute = (): TOut => {
    const nextLeft = left.getSnapshot();
    const nextRight = right.getSnapshot();
    if (Object.is(nextLeft, lastLeft) && Object.is(nextRight, lastRight)) return snapshot;
    lastLeft = nextLeft;
    lastRight = nextRight;
    const candidate = project(nextLeft, nextRight);
    if (!equals(snapshot, candidate)) snapshot = candidate;
    return snapshot;
  };

  const notify = (): void => {
    const next = recompute();
    if (equals(lastNotified, next)) return;
    lastNotified = next;
    for (const listener of Array.from(listeners)) {
      if (listeners.has(listener)) listener();
    }
  };

  return {
    getSnapshot: recompute,
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) {
        lastNotified = recompute();
        stopLeft = left.subscribe(notify);
        stopRight = Object.is(right, left) ? undefined : right.subscribe(notify);
      }
      return () => {
        if (!listeners.delete(listener) || listeners.size > 0) return;
        stopLeft?.();
        stopRight?.();
        stopLeft = undefined;
        stopRight = undefined;
      };
    },
  };
}

function sameSplitPair(
  a: readonly [string, string] | undefined,
  b: readonly [string, string] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a[0] === b[0] && a[1] === b[1];
}

function mapSessionStatus(state: SessionState): TerminalSessionStatus {
  return state;
}

function sameSessions(a: readonly TerminalSessionInfo[], b: readonly TerminalSessionInfo[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (!left || !right) return false;
    if (left.id !== right.id || left.title !== right.title || left.status !== right.status) return false;
  }
  return true;
}

/**
 * Resolves Sprockt's terminal CSS tokens via a hidden probe on `<body>`/`<html>` rather than
 * inside the terminal host, because a hidden mobile pane (`display: none`) skips style
 * recalculation in WebKit/Safari and would otherwise return stale `light-dark()` colors.
 */
export function readSprocktTerminalTheme(scheme: "light" | "dark"): TerminalThemeInput {
  const probe = document.createElement("span");
  probe.style.cssText =
    "position:fixed;visibility:hidden;pointer-events:none;width:0;height:0;overflow:hidden;";
  probe.style.colorScheme = scheme;
  (document.body ?? document.documentElement).append(probe);
  const style = getComputedStyle(probe);
  const read = (token: string): RgbColor => {
    probe.style.color = `var(${token})`;
    return parseCssColor(style.color) ?? FALLBACK_BLACK;
  };
  const background = read("--term-bg");
  const theme: TerminalThemeInput = {
    colorScheme: scheme,
    background,
    foreground: read("--ansi-fg"),
    cursor: read("--term-cursor"),
    cursorAccent: background,
    selectionBackground: read("--bg-selection"),
    selectionForeground: read("--fg"),
    ansi: ANSI_TOKENS.map(read),
    backgroundOpacity: 1,
    fontFamily: FONT_FAMILY,
    lineHeight: 1.15,
  };
  probe.remove();
  return theme;
}

export function createSprocktTerminalThemeSubscribable(
  scheme: Subscribable<"light" | "dark">,
): Subscribable<TerminalThemeInput> {
  // Workbench 0.1.24's createDerivedSubscribable skips subsequent subscribers on the same update
  // (fixed in 0.1.25, adopted in Slice 4d). Derive via combineSubscribables so every mounted
  // terminal receives palette updates.
  return combineSubscribables(scheme, scheme, readSprocktTerminalTheme);
}

interface AttachedSessionRecord {
  readonly browserSession: BrowserSession;
  readonly getToldSize: () => TerminalSize;
}

export interface WaffleTerminalBridge {
  readonly adapter: TerminalAdapter;
  bindTerminalHandle(sessionId: string, terminal: Terminal): void;
  reportRendererError(sessionId: string, message: string, cause?: unknown): void;
  clearTerminal(terminal: Terminal, attachment: TerminalAttachment | null): void;
}

function clearTerminal(terminal: Terminal, attachment: TerminalAttachment | null): void {
  terminal.clearSelection();
  terminal.write("\x1b[3J\x1b[2J\x1b[H");
  attachment?.write("\x0c");
  terminal.focus();
}

/** Normalizes a terminal file link candidate (`./foo`, `/workspace/foo`, `foo`) to a project-relative path. */
export function normalizeTerminalLinkPath(raw: string): string | undefined {
  let path = raw;
  if (path.startsWith(`${PROJECT_ROOT}/`)) {
    const rel = projectRelative(path);
    if (!rel) return undefined;
    path = rel;
  } else if (path.startsWith("/")) {
    return undefined;
  }
  while (path.startsWith("./")) path = path.slice(2);
  if (!path || path.endsWith("/") || path.includes("\0")) return undefined;
  const badSegment = path.split("/").find((seg) => seg === "" || seg === "." || seg === "..");
  if (badSegment !== undefined) return undefined;
  return path;
}

export function createWaffleTerminalBridge(
  workspace: WorkspaceSession,
  onOpenFile?: (path: string, location?: { readonly line?: number; readonly column?: number }) => void,
): WaffleTerminalBridge {
  const { terminals } = workspace;
  const attached = new Map<string, AttachedSessionRecord>();
  const handledErrorObjects = new WeakSet<object>();
  const handledPrimitiveErrors = new Set<unknown>();

  function markAdapterError(error: unknown): void {
    if (typeof error === "object" && error !== null) handledErrorObjects.add(error);
    else handledPrimitiveErrors.add(error);
  }

  function consumeAdapterError(cause: unknown): boolean {
    if (typeof cause === "object" && cause !== null) {
      if (!handledErrorObjects.has(cause)) return false;
      handledErrorObjects.delete(cause);
      return true;
    }
    if (!handledPrimitiveErrors.has(cause)) return false;
    handledPrimitiveErrors.delete(cause);
    return true;
  }

  const sessions = combineSubscribables(
    terminals.tabs,
    terminals.states,
    ({ tabs }, stateMap): readonly TerminalSessionInfo[] =>
      tabs.map((tab) => ({
        id: tab.id,
        title: tab.title,
        status: mapSessionStatus(stateMap[tab.id] ?? "starting"),
      })),
    sameSessions,
  );

  // Workbench 0.1.24's createDerivedSubscribable drops notifications when a sibling listener reads
  // getSnapshot() during the same flush (fixed in 0.1.25, adopted in Slice 4d). Derive via
  // combineSubscribables so sibling reads stay isolated until the 0.1.26 upgrade.
  const activeId = combineSubscribables(terminals.tabs, terminals.tabs, (state) => state.focused);
  const splitId = combineSubscribables(terminals.tabs, terminals.tabs, (state) => state.split);
  const splitPair = combineSubscribables<
    ReturnType<typeof terminals.tabs.getSnapshot>,
    ReturnType<typeof terminals.tabs.getSnapshot>,
    readonly [string, string] | undefined
  >(
    terminals.tabs,
    terminals.tabs,
    ({ active, split }) => (active && split ? [active, split] : undefined),
    sameSplitPair,
  );

  const adapter: TerminalAdapter = {
    sessions,
    activeId,
    splitId,
    splitPair,
    async createSession(options) {
      return terminals.create(options?.title ? { title: options.title } : undefined);
    },
    async closeSession(id) {
      terminals.close(id);
    },
    selectSession(id) {
      terminals.select(id);
    },
    renameSession(id, title) {
      terminals.rename(id, title);
    },
    toggleSplit() {
      terminals.toggleSplit();
    },
    async resolveFileLink(rawPath) {
      const normalized = normalizeTerminalLinkPath(rawPath);
      if (!normalized) return null;
      return (await workspace.files.size(normalized)) !== undefined ? normalized : null;
    },
    openFileLink(resolvedPath, location) {
      onOpenFile?.(resolvedPath, location);
    },
    async attach(sessionId, { initialSize, signal, onEvent }) {
      let told: TerminalSize = { columns: initialSize.cols, rows: initialSize.rows };
      let browserSession: BrowserSession;
      try {
        browserSession = await BrowserSession.create({
          runtime: workspace.runtime,
          wasmUrl: workspace.shell.wasmUrl,
          workerUrl: workspace.shell.workerUrl,
          cwd: workspace.shell.cwd,
          env: { ...workspace.shell.env },
          cols: initialSize.cols,
          rows: initialSize.rows,
          signal,
          onOutput: (bytes) => {
            terminals.emitOutput(sessionId, bytes);
            onEvent({ type: "output", data: bytes });
          },
          onState: (state, detail) => {
            if (signal.aborted) return;
            terminals.setState(sessionId, state, detail);
            if (state === "failed" && detail) {
              onEvent({ type: "error", message: detail });
            }
          },
        });
      } catch (error: unknown) {
        if (!signal.aborted) {
          const detail = error instanceof Error ? error.message : String(error);
          markAdapterError(error);
          terminals.setState(sessionId, "failed", detail);
        }
        throw error;
      }
      if (signal.aborted) {
        void browserSession.dispose().catch(() => {});
        return { write: () => {}, resize: () => {}, detach: () => {} };
      }

      attached.set(sessionId, { browserSession, getToldSize: () => told });

      // bash-web has no historical replay stream; open ReplayGate immediately after creation.
      onEvent({ type: "ready" });
      onEvent({ type: "replay-complete" });

      let disposed = false;
      const disposeSession = (): void => {
        if (disposed) return;
        disposed = true;
        attached.delete(sessionId);
        terminals.attach(sessionId, undefined);
        void browserSession.dispose().catch(() => {});
      };

      const attachment: TerminalAttachment = {
        write(data) {
          browserSession.input(data);
        },
        writeBytes(bytes) {
          browserSession.input(bytes);
        },
        resize(cols, rows) {
          if (cols === told.columns && rows === told.rows) return;
          told = { columns: cols, rows };
          browserSession.resize(cols, rows);
        },
        markRendered() {
          browserSession.markRendered();
        },
        detach: disposeSession,
      };
      return attachment;
    },
  };

  function bindTerminalHandle(sessionId: string, terminal: Terminal): void {
    const record = attached.get(sessionId);
    if (!record) return;
    const { browserSession, getToldSize } = record;
    let disposal: Promise<void> | undefined;
    const handle: TerminalHandle = {
      lines: () => terminal.visibleLines().map((line) => line.trimEnd()),
      size: () => {
        const { columns, rows } = terminal.geometry();
        return { screen: { columns, rows }, shell: getToldSize() };
      },
      focus: () => terminal.focus(),
      async submit(command) {
        await browserSession.submit(command);
        return browserSession.lastExit;
      },
      input: (data) => browserSession.input(data),
      interrupt: () => browserSession.interrupt(),
      isRunning: () => browserSession.running,
      clear() {
        terminal.clearSelection();
        terminal.write("\x1b[3J\x1b[2J\x1b[H");
        browserSession.input("\x0c");
      },
      getSelection: () => terminal.getSelection(),
      paste: (text) => void terminal.paste(text),
      dispose: () => (disposal ??= browserSession.dispose().catch(() => {})),
    };
    terminals.attach(sessionId, handle);
  }

  function reportRendererError(sessionId: string, message: string, cause?: unknown): void {
    if (cause !== undefined && consumeAdapterError(cause)) return;
    if (!terminals.handle(sessionId) && terminals.stateOf(sessionId) === "starting") {
      terminals.setState(sessionId, "failed", message);
    }
  }

  return { adapter, bindTerminalHandle, reportRendererError, clearTerminal };
}
