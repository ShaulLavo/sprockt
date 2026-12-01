// Thin `@shaulavo/workbench/core` LayoutAdapter backed by localStorage (global geometry) and
// Sprockt's 3-state terminal visibility (`open` | `collapsed` | `hidden`).
import {
  createDerivedSubscribable,
  createSubscribable,
  type GlobalPaneGeometry,
  type LayoutAdapter,
  type Subscribable,
  type WorkbenchPaneId,
} from "@shaulavo/workbench/core";
import type { SplitterChangeMeta } from "@shaulavo/workbench";
import {
  applyGlobalPaneGeometry,
  GLOBAL_LAYOUT_KEY,
  isPhonePane,
  layoutStorageKey,
  parseLayout,
  serializeLayout,
  toGlobalPaneGeometry,
  type PaneLayout,
  type PhonePane,
  type Splitter,
  type TerminalState,
} from "./layout";

export interface LayoutStore extends LayoutAdapter {
  readonly layout: Subscribable<PaneLayout>;
  /** The terminal's visibility state alone, so readers skip drag commits that do not change it. */
  readonly terminalState: Subscribable<TerminalState>;
  readonly activePane: Subscribable<PhonePane>;
  /** Shows and saves a layout. */
  set(next: PaneLayout): void;
  /** Commits a splitter interaction with full drag/keyboard metadata and persists the result. */
  commitPaneGeometry(pane: Splitter, next: GlobalPaneGeometry, meta: SplitterChangeMeta): void;
  setActivePane(pane: PhonePane): void;
}

function load(workspaceId: string): PaneLayout {
  try {
    const globalSaved = localStorage.getItem(GLOBAL_LAYOUT_KEY);
    if (globalSaved !== null) return parseLayout(globalSaved);
    const key = layoutStorageKey(workspaceId);
    const legacy = localStorage.getItem(key);
    const layout = parseLayout(legacy);
    if (legacy !== null) {
      save(layout);
      if (localStorage.getItem(GLOBAL_LAYOUT_KEY) !== null) localStorage.removeItem(key);
    }
    return layout;
  } catch {
    return parseLayout(null);
  }
}

function save(layout: PaneLayout): void {
  try {
    localStorage.setItem(GLOBAL_LAYOUT_KEY, serializeLayout(layout));
  } catch {
    // Storage blocked or full: the layout still works, it just is not remembered.
  }
}

export function createLayoutStore(workspaceId: string): LayoutStore {
  const layout = createSubscribable<PaneLayout>(load(workspaceId));
  const geometry = createDerivedSubscribable<PaneLayout, GlobalPaneGeometry>(layout, toGlobalPaneGeometry);
  const terminalState = createDerivedSubscribable<PaneLayout, TerminalState>(
    layout,
    (current) => current.terminalState,
  );
  const activePane = createSubscribable<PhonePane>("files");
  const mobileActivePane: Subscribable<WorkbenchPaneId> = activePane;

  return {
    layout,
    geometry,
    terminalState,
    activePane,
    mobileActivePane,
    set(next) {
      layout.set(next);
      save(next);
    },
    setGeometry(next) {
      layout.set(applyGlobalPaneGeometry(layout.getSnapshot(), next));
    },
    commitGeometry() {
      save(layout.getSnapshot());
    },
    commitPaneGeometry(pane, next, meta) {
      const updated = applyGlobalPaneGeometry(layout.getSnapshot(), next, pane, meta);
      layout.set(updated);
      save(updated);
    },
    setActivePane(pane) {
      activePane.set(pane);
    },
    setMobileActivePane(pane) {
      if (isPhonePane(pane)) activePane.set(pane);
    },
  };
}
