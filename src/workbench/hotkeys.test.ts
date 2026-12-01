import { describe, expect, test } from "bun:test";
import { createKeyInput } from "@shaulavo/hotkeys";
import { createSprocktHotkeys, SPROCKT_HOTKEY } from "./hotkeys";

const noop = () => {};

function createFakeDocument(): Document {
  const fakeWindow = {
    addEventListener: noop,
    removeEventListener: noop,
  };
  return {
    defaultView: fakeWindow,
    activeElement: null,
    documentElement: null,
    addEventListener: noop,
    removeEventListener: noop,
  } as unknown as Document;
}

function createFakeEvent(): KeyboardEvent {
  return {
    preventDefault: () => {},
    stopPropagation: () => {},
    target: null,
  } as unknown as KeyboardEvent;
}

describe("createSprocktHotkeys", () => {
  test("routes Ctrl+B and Ctrl+J to panes outside Terminal on Linux and yields inside Terminal", () => {
    const hotkeys = createSprocktHotkeys("linux", createFakeDocument());
    const fired: string[] = [];
    hotkeys.onRoot(SPROCKT_HOTKEY.toggleExplorer, () => void fired.push("explorer"));
    hotkeys.onRoot(SPROCKT_HOTKEY.toggleTerminal, () => void fired.push("terminal"));

    const terminalScope = hotkeys.adapter.getTerminalParentScope?.();
    expect(terminalScope?.dispatcher).toBe(hotkeys.dispatcher);
    expect(terminalScope?.parent).toBe(hotkeys.rootNode);

    const terminalNode = hotkeys.dispatcher.createNode({
      parent: hotkeys.rootNode,
      context: "Terminal",
    });

    // Focused in editor pane -> Ctrl+B / Ctrl+J toggle explorer and terminal.
    hotkeys.dispatcher.focus(hotkeys.editorPaneNode);
    const fakeEvent = createFakeEvent();
    expect(
      hotkeys.dispatcher.handleKey(
        createKeyInput({ key: "b", code: "KeyB", modifiers: { ctrl: true } }),
        fakeEvent,
      ),
    ).toBe(true);
    expect(
      hotkeys.dispatcher.handleKey(
        createKeyInput({ key: "j", code: "KeyJ", modifiers: { ctrl: true } }),
        fakeEvent,
      ),
    ).toBe(true);
    expect(fired).toEqual(["explorer", "terminal"]);

    // Focused in terminal -> Ctrl+B and Ctrl+J yield to the shell, while Ctrl+` still toggles.
    fired.length = 0;
    hotkeys.dispatcher.focus(terminalNode);
    expect(
      hotkeys.dispatcher.handleKey(
        createKeyInput({ key: "b", code: "KeyB", modifiers: { ctrl: true } }),
        fakeEvent,
      ),
    ).toBe(false);
    expect(
      hotkeys.dispatcher.handleKey(
        createKeyInput({ key: "j", code: "KeyJ", modifiers: { ctrl: true } }),
        fakeEvent,
      ),
    ).toBe(false);
    expect(
      hotkeys.dispatcher.handleKey(
        createKeyInput({ key: "`", code: "Backquote", modifiers: { ctrl: true } }),
        fakeEvent,
      ),
    ).toBe(true);
    expect(fired).toEqual(["terminal"]);

    terminalNode.remove();
    hotkeys.dispose();
  });

  test("scopes Mod+F to EditorPane and formats effective keymap hints dynamically", () => {
    const hotkeys = createSprocktHotkeys("mac", createFakeDocument());
    let findCalls = 0;
    hotkeys.onEditorPane(SPROCKT_HOTKEY.find, () => {
      findCalls += 1;
      return true;
    });

    const fakeEvent = createFakeEvent();
    hotkeys.dispatcher.focus(hotkeys.rootNode);
    expect(
      hotkeys.dispatcher.handleKey(
        createKeyInput({ key: "f", code: "KeyF", modifiers: { meta: true } }),
        fakeEvent,
      ),
    ).toBe(false);
    expect(findCalls).toBe(0);

    hotkeys.dispatcher.focus(hotkeys.editorPaneNode);
    expect(
      hotkeys.dispatcher.handleKey(
        createKeyInput({ key: "f", code: "KeyF", modifiers: { meta: true } }),
        fakeEvent,
      ),
    ).toBe(true);
    expect(findCalls).toBe(1);

    // Inside Singapore's text surface, Mod+F yields to Singapore so its own Find toggle runs.
    hotkeys.dispatcher.focus(hotkeys.editorSurfaceNode);
    expect(
      hotkeys.dispatcher.handleKey(
        createKeyInput({ key: "f", code: "KeyF", modifiers: { meta: true } }),
        fakeEvent,
      ),
    ).toBe(false);
    expect(findCalls).toBe(1);

    // Ghostty keymap hints reflect active bindings and omit unbound terminal.paste.
    expect(hotkeys.adapter.formatHint("terminal.copy")).toBeDefined();
    expect(hotkeys.adapter.formatHint("terminal.paste")).toBeUndefined();
    expect(hotkeys.adapter.formatHint(SPROCKT_HOTKEY.save)).toBeDefined();

    hotkeys.dispose();
  });
});
