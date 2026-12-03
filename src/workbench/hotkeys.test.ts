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

  const shellKeys = [
    { label: "Ctrl+P", key: "p", code: "KeyP", modifiers: { ctrl: true } },
    { label: "Ctrl+S", key: "s", code: "KeyS", modifiers: { ctrl: true } },
    { label: "Ctrl+1", key: "1", code: "Digit1", modifiers: { ctrl: true } },
    { label: "Ctrl+2", key: "2", code: "Digit2", modifiers: { ctrl: true } },
    { label: "Ctrl+3", key: "3", code: "Digit3", modifiers: { ctrl: true } },
    { label: "Alt+W", key: "w", code: "KeyW", modifiers: { alt: true } },
  ] as const;

  for (const platform of ["linux", "windows", "mac"] as const) {
    test(`leaves readline keys to a focused terminal on ${platform}`, () => {
      const hotkeys = createSprocktHotkeys(platform, createFakeDocument());
      const fired: string[] = [];
      for (const command of Object.values(SPROCKT_HOTKEY)) {
        hotkeys.onRoot(command, () => void fired.push(command));
      }
      const terminalNode = hotkeys.dispatcher.createNode({ parent: hotkeys.rootNode, context: "Terminal" });
      const press = (stroke: (typeof shellKeys)[number]) =>
        hotkeys.dispatcher.handleKey(
          createKeyInput({ key: stroke.key, code: stroke.code, modifiers: stroke.modifiers }),
          createFakeEvent(),
        );

      hotkeys.dispatcher.focus(terminalNode);
      for (const stroke of shellKeys) expect([stroke.label, press(stroke)]).toEqual([stroke.label, false]);
      expect(fired).toEqual([]);

      // Outside the terminal the same keys keep their IDE meaning where they are bound.
      hotkeys.dispatcher.focus(hotkeys.editorPaneNode);
      expect(press(shellKeys[5])).toBe(true);
      expect(fired).toEqual([SPROCKT_HOTKEY.closeTab]);
      for (const stroke of platform === "mac" ? [shellKeys[1]] : shellKeys.slice(0, 5)) {
        expect([stroke.label, press(stroke)]).toEqual([stroke.label, true]);
      }
      const ideCommands =
        platform === "mac"
          ? [SPROCKT_HOTKEY.save]
          : [
              SPROCKT_HOTKEY.quickOpen,
              SPROCKT_HOTKEY.save,
              SPROCKT_HOTKEY.focusEditor,
              SPROCKT_HOTKEY.focusPreview,
              SPROCKT_HOTKEY.focusTerminal,
            ];
      expect(fired.slice(1)).toEqual(ideCommands);

      terminalNode.remove();
      hotkeys.dispose();
    });
  }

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

describe("menu hints", () => {
  test("show each command's first keymap chord for the platform, and none for unbound commands", () => {
    const expected = {
      linux: { toggle: "Ctrl+J", palette: "Ctrl+Shift+P", copy: "Ctrl+Shift+C" },
      mac: { toggle: "⌘ J", palette: "⇧ ⌘ P", copy: "⌘ C" },
    } as const;
    for (const platform of ["linux", "mac"] as const) {
      const hotkeys = createSprocktHotkeys(platform, createFakeDocument());
      const hint = (command: string) => hotkeys.adapter.formatHint(command);
      expect({
        toggle: hint(SPROCKT_HOTKEY.toggleTerminal),
        palette: hint(SPROCKT_HOTKEY.commandPalette),
        copy: hint("terminal.copy"),
      }).toEqual(expected[platform]);
      expect(hint("terminal.paste")).toBeUndefined();
      hotkeys.dispose();
    }
  });
});
