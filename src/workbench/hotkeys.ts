// Unified per-workspace @shaulavo/hotkeys BrowserDispatcher composing Ghostty's hosted terminal
// keymap with Sprockt's workbench and editor bindings.
import {
  createBrowserDispatcher,
  detectPlatform,
  formatForDisplay,
  normalizeHotkey,
  type Binding,
  type BrowserDispatcher,
  type FocusNode,
  type KeymapEntry,
} from "@shaulavo/hotkeys";
import type { HotkeyAdapter, WorkbenchCommand } from "@shaulavo/workbench/core";
import { ghosttyKeymap } from "ghostty-webgpu/hotkeys";
import { SPROCKT_HOTKEY, type SprocktHotkeyCommandId } from "../workspace/session/slots";

export { SPROCKT_HOTKEY, type SprocktHotkeyCommandId };

export type SprocktPlatform = "mac" | "windows" | "linux";

export function buildSprocktBindings(platform: SprocktPlatform): readonly Binding[] {
  const mac = platform === "mac";
  // Off macOS, Mod is Control, so these keys belong to the shell (readline history, i-search,
  // kill ring) while the terminal has focus. Alt+W is the shell's on every platform.
  const outsideTerminal = mac ? undefined : "!Terminal";
  const bindings: Binding[] = [
    { keys: "Mod+B", command: SPROCKT_HOTKEY.toggleExplorer, context: outsideTerminal },
    { keys: "Mod+J", command: SPROCKT_HOTKEY.toggleTerminal, context: outsideTerminal },
    { keys: "Control+`", command: SPROCKT_HOTKEY.toggleTerminal },
    { keys: "Mod+Shift+E", command: SPROCKT_HOTKEY.focusExplorer },
    { keys: "Mod+1", command: SPROCKT_HOTKEY.focusEditor, context: outsideTerminal },
    { keys: "Mod+2", command: SPROCKT_HOTKEY.focusPreview, context: outsideTerminal },
    { keys: "Mod+3", command: SPROCKT_HOTKEY.focusTerminal, context: outsideTerminal },
    { keys: "Mod+S", command: SPROCKT_HOTKEY.save, context: outsideTerminal },
    { keys: "Mod+P", command: SPROCKT_HOTKEY.quickOpen, context: outsideTerminal },
    { keys: "Mod+Shift+P", command: SPROCKT_HOTKEY.commandPalette },
    { keys: "F1", command: SPROCKT_HOTKEY.commandPalette },
    { keys: "Mod+Shift+F", command: SPROCKT_HOTKEY.searchInFiles },
    { keys: "Alt+W", command: SPROCKT_HOTKEY.closeTab, context: "!Terminal" },
    {
      keys: mac ? "Mod+Alt+ArrowLeft" : "Control+PageUp",
      command: SPROCKT_HOTKEY.prevTab,
    },
    {
      keys: mac ? "Mod+Alt+ArrowRight" : "Control+PageDown",
      command: SPROCKT_HOTKEY.nextTab,
    },
    { keys: "Mod+F", command: SPROCKT_HOTKEY.find, context: "EditorPane && !EditorSurface" },
  ];
  if (mac) {
    // macOS also keeps Control+S available for saving in text fields, but not in the shell.
    bindings.push({ keys: "Control+S", command: SPROCKT_HOTKEY.save, context: "!Terminal" });
  }
  return bindings;
}

function strokeToString(stroke: unknown, platform: SprocktPlatform): string {
  if (typeof stroke === "string") return stroke;
  return normalizeHotkey(stroke as Parameters<typeof normalizeHotkey>[0], { platform });
}

function bindingKeysToString(keys: Binding["keys"], platform: SprocktPlatform): string {
  if (typeof keys === "string") return keys;
  if (Array.isArray(keys)) return keys.map((stroke) => strokeToString(stroke, platform)).join(" ");
  return strokeToString(keys, platform);
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function collectCommandBindings(
  entries: readonly KeymapEntry[],
  platform: SprocktPlatform,
): Map<string, string[]> {
  const bindingsByCommand = new Map<string, string[]>();
  for (const entry of entries) {
    if ("unbind" in entry || !entry.command) continue;
    const keyStr = bindingKeysToString(entry.keys, platform);
    const list = bindingsByCommand.get(entry.command);
    if (list) list.push(keyStr);
    else bindingsByCommand.set(entry.command, [keyStr]);
  }
  return bindingsByCommand;
}

export interface SprocktHotkeys {
  readonly platform: SprocktPlatform;
  readonly dispatcher: BrowserDispatcher;
  readonly rootNode: FocusNode<KeyboardEvent>;
  readonly editorPaneNode: FocusNode<KeyboardEvent>;
  readonly editorSurfaceNode: FocusNode<KeyboardEvent>;
  readonly adapter: HotkeyAdapter;
  attachRoot(element: Element | null): () => void;
  attachEditorPane(element: Element | null): () => void;
  attachEditorSurface(element: Element | null): () => void;
  onRoot(command: string, handler: (event: KeyboardEvent | null) => boolean | void): () => void;
  onEditorPane(command: string, handler: (event: KeyboardEvent | null) => boolean | void): () => void;
  dispose(): void;
}

function resolveDocument(root?: HTMLElement | Document): Document | undefined {
  if (root && "documentElement" in root) return root;
  if (typeof document !== "undefined") return document;
  return undefined;
}

export function createSprocktHotkeys(
  platform: SprocktPlatform = detectPlatform(),
  root?: HTMLElement | Document,
): SprocktHotkeys {
  const keymap: readonly KeymapEntry[] = ghosttyKeymap[platform].concat(buildSprocktBindings(platform));
  const dispatcher = createBrowserDispatcher({
    platform,
    keymap,
    capture: true,
    ...(root ? { root } : {}),
  });
  const rootNode = dispatcher.createNode({ context: "Workbench" });
  const editorPaneNode = dispatcher.createNode({ parent: rootNode, context: "EditorPane" });
  const editorSurfaceNode = dispatcher.createNode({ parent: editorPaneNode, context: "EditorSurface" });
  const doc = resolveDocument(root);
  const detachDocumentRoot = doc?.documentElement
    ? dispatcher.attachElement(rootNode, doc.documentElement)
    : () => {};

  const bindingsByCommand = collectCommandBindings(keymap, platform);

  function getBindings(commandId: string): readonly string[] {
    return bindingsByCommand.get(commandId) ?? [];
  }

  function formatHint(commandId: string): string | undefined {
    const first = bindingsByCommand.get(commandId)?.[0];
    if (!first) return undefined;
    const strokes = first.split(" ").filter(Boolean);
    if (strokes.length === 0) return undefined;
    return strokes.map((stroke) => formatForDisplay(stroke, { platform })).join(" ");
  }

  const adapter: HotkeyAdapter = {
    registerCommands(commands: readonly WorkbenchCommand[]) {
      const cleanups = commands.map((cmd) =>
        rootNode.handle(cmd.id, () => {
          if (cmd.enabled && !cmd.enabled()) return false;
          void cmd.run();
          return true;
        }),
      );
      return () => {
        for (const stop of cleanups) stop();
      };
    },
    getBindings,
    formatHint,
    isTextEntryTarget: isEditableTarget,
    getTerminalParentScope: () => ({ dispatcher, parent: rootNode }),
  };

  let detachRootEl: (() => void) | undefined;
  let detachEditorEl: (() => void) | undefined;
  let detachSurfaceEl: (() => void) | undefined;

  return {
    platform,
    dispatcher,
    rootNode,
    editorPaneNode,
    editorSurfaceNode,
    adapter,
    attachRoot(element) {
      detachRootEl?.();
      detachRootEl = element ? dispatcher.attachElement(rootNode, element) : undefined;
      return () => {
        detachRootEl?.();
        detachRootEl = undefined;
      };
    },
    attachEditorPane(element) {
      detachEditorEl?.();
      detachEditorEl = element ? dispatcher.attachElement(editorPaneNode, element) : undefined;
      return () => {
        detachEditorEl?.();
        detachEditorEl = undefined;
      };
    },
    attachEditorSurface(element) {
      detachSurfaceEl?.();
      detachSurfaceEl = element ? dispatcher.attachElement(editorSurfaceNode, element) : undefined;
      return () => {
        detachSurfaceEl?.();
        detachSurfaceEl = undefined;
      };
    },
    onRoot: (command, handler) => rootNode.handle(command, ({ source }) => handler(source)),
    onEditorPane: (command, handler) => editorPaneNode.handle(command, ({ source }) => handler(source)),
    dispose() {
      detachSurfaceEl?.();
      detachEditorEl?.();
      detachRootEl?.();
      detachDocumentRoot();
      editorSurfaceNode.remove();
      editorPaneNode.remove();
      rootNode.remove();
      dispatcher.dispose();
    },
  };
}
