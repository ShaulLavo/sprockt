// The desktop pane layout as plain data: persisted sizes, open flags, 3-state terminal visibility,
// and conversion to/from `@shaulavo/workbench/core`'s `GlobalPaneGeometry`.
import { LAYOUT_LIMITS, type GlobalPaneGeometry, type SplitterId } from "@shaulavo/workbench/core";
import type { SplitterChangeMeta } from "@shaulavo/workbench";

/** A drag handle between two panes, named after the pane it resizes. */
export type Splitter = SplitterId;

/** Minimum pointer movement before a collapsed terminal drag hides the tab strip. */
export const DRAG_THRESHOLD_PX = 3;

/** The panes a phone shows one at a time. */
export type PhonePane = "files" | "code" | "preview" | "terminal";

/**
 * The terminal pane's desktop visibility:
 * - `open`: expanded body + tab strip (`terminal` px)
 * - `collapsed`: body minimized, tab strip visible (`--tab-h`)
 * - `hidden`: completely hidden, tab strip included (`0px`)
 */
export type TerminalState = "open" | "collapsed" | "hidden";

export interface PaneLayout {
  /** Explorer width in CSS pixels. */
  readonly explorer: number;
  /** Preview share of the editor and preview row, from 0 to 1. */
  readonly preview: number;
  /** Terminal panel height in CSS pixels. */
  readonly terminal: number;
  readonly explorerOpen: boolean;
  readonly previewOpen: boolean;
  readonly terminalState: TerminalState;
}

export const DEFAULT_LAYOUT: PaneLayout = {
  explorer: 232,
  preview: 0.36,
  terminal: 236,
  explorerOpen: true,
  previewOpen: true,
  terminalState: "open",
};

export const GLOBAL_LAYOUT_KEY = "sprockt:layout:v1";

/** Legacy per-workspace key, kept only for one-way migration into GLOBAL_LAYOUT_KEY. */
export const layoutStorageKey = (workspaceId: string) => `sprockt:layout:${workspaceId}`;

export function isPhonePane(value: string): value is PhonePane {
  return value === "files" || value === "code" || value === "preview" || value === "terminal";
}

export function isOpen(layout: PaneLayout, splitter: Splitter): boolean {
  if (splitter === "explorer") return layout.explorerOpen;
  if (splitter === "preview") return layout.previewOpen;
  return layout.terminalState !== "hidden";
}

export function setOpen(layout: PaneLayout, splitter: Splitter, open: boolean): PaneLayout {
  if (splitter === "explorer") return { ...layout, explorerOpen: open };
  if (splitter === "preview") return { ...layout, previewOpen: open };
  return { ...layout, terminalState: open ? "open" : "hidden" };
}

export function setTerminalState(layout: PaneLayout, terminalState: TerminalState): PaneLayout {
  return { ...layout, terminalState };
}

export function toggleTerminalCollapsed(layout: PaneLayout): PaneLayout {
  const next: TerminalState = layout.terminalState === "open" ? "collapsed" : "open";
  return { ...layout, terminalState: next };
}

export function toGlobalPaneGeometry(layout: PaneLayout): GlobalPaneGeometry {
  return {
    explorerWidthPx: layout.explorer,
    previewFraction: layout.preview,
    terminalHeightPx: layout.terminal,
    explorerOpen: layout.explorerOpen,
    previewOpen: layout.previewOpen,
    terminalOpen: layout.terminalState === "open",
  };
}

export function resolveTerminalState(
  previous: TerminalState,
  terminalOpen: boolean,
  pane?: Splitter,
  meta?: SplitterChangeMeta,
): TerminalState {
  if (terminalOpen) return "open";
  if (previous === "collapsed") {
    if (pane === "terminal" && meta?.source === "drag" && (meta.dragGrowthPx ?? 0) <= -DRAG_THRESHOLD_PX) {
      return "hidden";
    }
    return "collapsed";
  }
  return "hidden";
}

export function applyGlobalPaneGeometry(
  previous: PaneLayout,
  next: GlobalPaneGeometry,
  pane?: Splitter,
  meta?: SplitterChangeMeta,
): PaneLayout {
  return {
    explorer: next.explorerWidthPx,
    preview: next.previewFraction,
    terminal: next.terminalHeightPx,
    explorerOpen: next.explorerOpen,
    previewOpen: next.previewOpen,
    terminalState: resolveTerminalState(previous.terminalState, next.terminalOpen, pane, meta),
  };
}

function parseTerminalState(value: Record<string, unknown>): TerminalState {
  if (
    value.terminalState === "open" ||
    value.terminalState === "collapsed" ||
    value.terminalState === "hidden"
  ) {
    return value.terminalState;
  }
  if (value.terminalOpen === false) return "hidden";
  return DEFAULT_LAYOUT.terminalState;
}

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max));
const finite = (value: unknown, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;
const flag = (value: unknown, fallback: boolean) => (typeof value === "boolean" ? value : fallback);

/** Reads a stored layout. Anything missing, malformed or out of range falls back to the default. */
export function parseLayout(text: string | null | undefined): PaneLayout {
  if (!text) return DEFAULT_LAYOUT;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return DEFAULT_LAYOUT;
  }
  if (typeof raw !== "object" || raw === null) return DEFAULT_LAYOUT;
  const value = raw as Record<string, unknown>;
  return {
    explorer: clamp(
      finite(value.explorer, DEFAULT_LAYOUT.explorer),
      LAYOUT_LIMITS.explorerMinPx,
      LAYOUT_LIMITS.explorerMaxPx,
    ),
    preview: clamp(finite(value.preview, DEFAULT_LAYOUT.preview), 0.1, 0.9),
    terminal: Math.max(finite(value.terminal, DEFAULT_LAYOUT.terminal), LAYOUT_LIMITS.terminalMinPx),
    explorerOpen: flag(value.explorerOpen, true),
    previewOpen: flag(value.previewOpen, true),
    terminalState: parseTerminalState(value),
  };
}

export const serializeLayout = (layout: PaneLayout) => JSON.stringify(layout);
