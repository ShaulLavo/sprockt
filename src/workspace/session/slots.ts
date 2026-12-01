// Places in the workbench frame that other slices fill without importing the frame: status bar
// items (the branch, the dev server, the cursor position) and commands the title bar offers a
// button for (quick open, share, download, the workspace switcher). Both live on the
// WorkspaceSession as plain data.
import { createSubscribable, type Subscribable } from "@shaulavo/workbench/core";
import type { IconName } from "../../ui/icons";

export type StatusTone = "neutral" | "ok" | "warn" | "danger";

/** A secondary control on a status item, such as the dev server's stop button. */
export interface StatusAction {
  readonly label: string;
  readonly icon: IconName;
  run(): void;
}

export interface StatusItem {
  readonly text: string;
  /** Tooltip and accessible description. */
  readonly title?: string;
  readonly tone?: StatusTone;
  readonly icon?: IconName;
  /** `start` is the left end of the bar, `end` the right. Defaults to `start`. */
  readonly side?: "start" | "end";
  /** Lower numbers sit further left. Defaults to 0. */
  readonly order?: number;
  readonly onClick?: () => void;
  readonly action?: StatusAction;
}

/** Well-known status item ids, so two slices never fill the same place twice. */
export const STATUS_SLOT = {
  /** Git branch (a later slice). Shown in the title bar under the workspace name and in the status bar. */
  branch: "branch",
  /**
   * The dev server (slice 5). Shown as the title bar pill, not in the status bar: `text` is the
   * port (":5173"), `tone: "ok"` while it runs, and `action` is the stop button.
   */
  devServer: "dev-server",
  /** Cursor position and language of the open file (slice 3). */
  cursor: "cursor",
  language: "language",
  /** TypeScript language server readiness (shown while waiting for `node_modules`). */
  typescript: "typescript",
} as const;

export interface StatusEntry extends StatusItem {
  readonly id: string;
}

export interface StatusItems {
  /** Every item, sorted by side and order. */
  readonly items: Subscribable<readonly StatusEntry[]>;
  get(id: string): StatusItem | undefined;
  /** Sets or, with `undefined`, removes an item. */
  set(id: string, item: StatusItem | undefined): void;
}

export function sortStatus(entries: readonly StatusEntry[]): StatusEntry[] {
  const rank = (entry: StatusEntry) => (entry.side === "end" ? 1 : 0);
  return entries.toSorted((a, b) => rank(a) - rank(b) || (a.order ?? 0) - (b.order ?? 0));
}

export function createStatusItems(): StatusItems {
  const map = new Map<string, StatusItem>();
  const items = createSubscribable<readonly StatusEntry[]>([]);
  return {
    items,
    get: (id) => map.get(id),
    set(id, item) {
      if (item === undefined) map.delete(id);
      else map.set(id, item);
      items.set(sortStatus(Array.from(map, ([entryId, entry]) => ({ ...entry, id: entryId }))));
    },
  };
}

/** Commands the frame offers a button for. Each button shows only once a slice registers it. */
export const COMMAND = {
  /** Open a file by name (slice 3's Cmd+P): the title bar search field and the phone search icon. */
  quickOpen: "quick-open",
  /** Share link for the workspace (slice 4). */
  share: "share",
  /** Download the workspace as a ZIP (slice 2). */
  download: "download",
  /** Switch to another workspace (slice 1): the workspace name becomes a menu button. */
  switchWorkspace: "switch-workspace",
  /** Save the file on screen, save every unsaved file, and turn autosave on or off (the editor). */
  save: "save",
  saveAll: "save-all",
  autosave: "autosave",
  toggleExplorer: "toggle-explorer",
  toggleTerminal: "toggle-terminal",
  togglePreview: "toggle-preview",
  focusExplorer: "focus-explorer",
  focusEditor: "focus-editor",
  focusTerminal: "focus-terminal",
} as const;

/** Keymap command ids shared between the workbench dispatcher and slice panes. */
export const SPROCKT_HOTKEY = {
  toggleExplorer: "sprockt.workbench.toggleExplorer",
  toggleTerminal: "sprockt.workbench.toggleTerminal",
  focusExplorer: "sprockt.workbench.focusExplorer",
  focusEditor: "sprockt.workbench.focusEditor",
  focusPreview: "sprockt.workbench.focusPreview",
  focusTerminal: "sprockt.workbench.focusTerminal",
  save: "sprockt.editor.save",
  quickOpen: "sprockt.workbench.quickOpen",
  commandPalette: "sprockt.workbench.commandPalette",
  searchInFiles: "sprockt.workbench.searchInFiles",
  closeTab: "sprockt.editor.closeTab",
  prevTab: "sprockt.editor.prevTab",
  nextTab: "sprockt.editor.nextTab",
  find: "sprockt.editor.find",
} as const;

export type SprocktHotkeyCommandId = (typeof SPROCKT_HOTKEY)[keyof typeof SPROCKT_HOTKEY];

export interface EditorHotkeyScope {
  readonly adapter: { formatHint(commandId: string): string | undefined };
  attachEditorPane(element: Element | null): () => void;
  attachEditorSurface(element: Element | null): () => void;
  onRoot(command: string, handler: (event: KeyboardEvent | null) => boolean | void): () => void;
  onEditorPane(command: string, handler: (event: KeyboardEvent | null) => boolean | void): () => void;
}

export interface Command {
  /** The button's label, in the registering slice's copy. */
  readonly label: string;
  readonly icon?: IconName;
  /** The keyboard shortcut as shown to the user, such as "⌘P". */
  readonly shortcut?: string;
  /** A count that puts a dot on the phone menu and a badge on the item. */
  readonly badge?: Subscribable<number>;
  run(): void;
}

export interface Commands {
  /** Registers a command; the returned function unregisters it. */
  register(id: string, command: Command): () => void;
  get(id: string): Command | undefined;
  /** Every registered command with its id, for reactive readers. */
  readonly list: Subscribable<readonly (Command & { readonly id: string })[]>;
  /** Every registered command with its id, for the command palette. */
  all(): readonly (Command & { readonly id: string })[];
  run(id: string): void;
}

export function createCommands(): Commands {
  const map = new Map<string, Command>();
  const list = createSubscribable<readonly (Command & { readonly id: string })[]>([]);
  const publish = () => list.set(Array.from(map, ([id, command]) => ({ ...command, id })));
  return {
    register(id, command) {
      map.set(id, command);
      publish();
      return () => {
        if (map.get(id) !== command) return;
        map.delete(id);
        publish();
      };
    },
    get: (id) => map.get(id),
    list,
    all: () => list.getSnapshot(),
    run: (id) => map.get(id)?.run(),
  };
}
