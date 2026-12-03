import { describe, expect, test } from "bun:test";
import { DEFAULT_PANE_GEOMETRY, setSplitterOpen } from "@shaulavo/workbench/core";
import { isPhonePane, isShown, setShown } from "./layout";

describe("showing and hiding panes", () => {
  test("hiding a collapsed terminal removes its tab strip, and showing it opens it", () => {
    const collapsed = { ...DEFAULT_PANE_GEOMETRY, terminalState: "collapsed" as const };
    expect(isShown(collapsed, "terminal")).toBe(true);
    // Workbench's splitter rule keeps a collapsed terminal collapsed; the toggle hides it.
    expect(setSplitterOpen(collapsed, "terminal", false).terminalState).toBe("collapsed");

    const hidden = setShown(collapsed, "terminal", false);
    expect(hidden.terminalState).toBe("hidden");
    expect(isShown(hidden, "terminal")).toBe(false);

    const reopened = setShown(hidden, "terminal", true);
    expect(reopened.terminalState).toBe("open");
    expect(setShown(collapsed, "terminal", true).terminalState).toBe("open");
  });

  test("the side panes follow their open flags", () => {
    const closed = setShown(setShown(DEFAULT_PANE_GEOMETRY, "explorer", false), "preview", false);
    expect([isShown(closed, "explorer"), isShown(closed, "preview")]).toEqual([false, false]);
    expect(isShown(setShown(closed, "preview", true), "preview")).toBe(true);
  });

  test("phone pane names are the four slots and nothing inherited", () => {
    expect(["files", "code", "preview", "terminal"].every(isPhonePane)).toBe(true);
    expect(isPhonePane("explorer")).toBe(false);
    expect(isPhonePane("toString")).toBe(false);
  });
});
