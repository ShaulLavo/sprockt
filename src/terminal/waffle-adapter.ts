// Adapts Sprockt's workspace-owned TerminalStore and CSS light-dark() tokens onto
// @shaulavo/workbench/core's TerminalAdapter and @shaulavo/workbench/terminal's TerminalThemeInput.
import {
  createDerivedSubscribable,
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
import type { SessionState } from "./session";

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
  return createDerivedSubscribable(scheme, readSprocktTerminalTheme);
}

export interface WaffleTerminalBridge {
  readonly adapter: TerminalAdapter;
  bindTerminalHandle(sessionId: string, terminal: Terminal): void;
  clearTerminal(sessionId: string, terminal: Terminal, attachment: TerminalAttachment | null): void;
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

  const activeId = createDerivedSubscribable(terminals.tabs, (state) => state.focused);
  const splitId = createDerivedSubscribable(terminals.tabs, (state) => state.split);
  const splitPair = createDerivedSubscribable(
    terminals.tabs,
    ({ active, split }): readonly [string, string] | undefined =>
      active && split ? [active, split] : undefined,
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
    attach(sessionId, options) {
      return terminals.attachView(sessionId, options);
    },
  };

  function bindTerminalHandle(sessionId: string, terminal: Terminal): void {
    terminals.bindView(sessionId, {
      lines: () => terminal.visibleLines().map((line) => line.trimEnd()),
      screenSize: () => {
        const { columns, rows } = terminal.geometry();
        return { columns, rows };
      },
      focus: () => terminal.focus(),
      getSelection: () => terminal.getSelection(),
      paste: (text) => void terminal.paste(text),
      clearScreen: () => {
        terminal.clearSelection();
        terminal.write("\x1b[3J\x1b[2J\x1b[H");
      },
    });
  }

  function clearTerminal(sessionId: string, terminal: Terminal, attachment: TerminalAttachment | null): void {
    terminals.clearHistory(sessionId);
    terminal.clearSelection();
    terminal.write("\x1b[3J\x1b[2J\x1b[H");
    attachment?.write("\x0c");
    terminal.focus();
  }

  return { adapter, bindTerminalHandle, clearTerminal };
}
