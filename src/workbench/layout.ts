// Sprockt's pane names and the show/hide rule its commands and activity bar use, over
// `@shaulavo/workbench`'s three-state `GlobalPaneGeometry`.
import { setSplitterOpen, type GlobalPaneGeometry, type SplitterId } from "@shaulavo/workbench/core";
import type { DesktopSplitSlot } from "@shaulavo/workbench";

/** The panes a phone shows one at a time. */
export type PhonePane = "files" | "code" | "preview" | "terminal";

/** The grid slot each pane lives in. */
export const PANE_SLOT: Readonly<Record<PhonePane, DesktopSplitSlot>> = {
  files: "explorer",
  code: "editor",
  preview: "preview",
  terminal: "terminal",
};

export function isPhonePane(value: string): value is PhonePane {
  return Object.hasOwn(PANE_SLOT, value);
}

/** Whether a pane is on screen. A collapsed terminal still shows its tab strip. */
export function isShown(geometry: GlobalPaneGeometry, splitter: SplitterId): boolean {
  if (splitter === "explorer") return geometry.explorerOpen;
  if (splitter === "preview") return geometry.previewOpen;
  return geometry.terminalState !== "hidden";
}

/** Shows or hides a pane completely: hiding a collapsed terminal removes its tab strip too. */
export function setShown(
  geometry: GlobalPaneGeometry,
  splitter: SplitterId,
  shown: boolean,
): GlobalPaneGeometry {
  if (splitter !== "terminal") return setSplitterOpen(geometry, splitter, shown);
  return { ...geometry, terminalState: shown ? "open" : "hidden" };
}
