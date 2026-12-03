// `@shaulavo/workbench/core`'s LayoutAdapter over localStorage, plus the pane a phone shows.
import {
  createDerivedSubscribable,
  createSubscribable,
  loadGlobalPaneGeometry,
  saveGlobalPaneGeometry,
  type GlobalPaneGeometry,
  type LayoutAdapter,
  type Subscribable,
  type TerminalPaneState,
  type WorkbenchPaneId,
} from "@shaulavo/workbench/core";
import { isPhonePane, type PhonePane } from "./layout";

export interface LayoutStore extends LayoutAdapter {
  /** The terminal's state alone, so readers skip drag commits that do not change it. */
  readonly terminalState: Subscribable<TerminalPaneState>;
  readonly activePane: Subscribable<PhonePane>;
  /** Shows and saves a layout. */
  set(next: GlobalPaneGeometry): void;
  setActivePane(pane: PhonePane): void;
}

/** Reading `localStorage` throws where storage is blocked; the layout then lasts the session. */
function storage(): Storage | undefined {
  try {
    return localStorage;
  } catch {
    return undefined;
  }
}

export function createLayoutStore(): LayoutStore {
  const geometry = createSubscribable<GlobalPaneGeometry>(loadGlobalPaneGeometry(storage()));
  const terminalState = createDerivedSubscribable(geometry, (current) => current.terminalState);
  const activePane = createSubscribable<PhonePane>("files");
  const mobileActivePane: Subscribable<WorkbenchPaneId> = activePane;

  return {
    geometry,
    terminalState,
    activePane,
    mobileActivePane,
    set(next) {
      geometry.set(next);
      saveGlobalPaneGeometry(next, storage());
    },
    setGeometry(next) {
      geometry.set(next);
    },
    commitGeometry() {
      saveGlobalPaneGeometry(geometry.getSnapshot(), storage());
    },
    setActivePane(pane) {
      activePane.set(pane);
    },
    setMobileActivePane(pane) {
      if (isPhonePane(pane)) activePane.set(pane);
    },
  };
}
