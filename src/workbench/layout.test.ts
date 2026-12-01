import { describe, expect, test } from "bun:test";
import { LAYOUT_LIMITS } from "@shaulavo/workbench/core";
import {
  applyGlobalPaneGeometry,
  DEFAULT_LAYOUT,
  DRAG_THRESHOLD_PX,
  isOpen,
  parseLayout,
  resolveTerminalState,
  serializeLayout,
  setOpen,
  toggleTerminalCollapsed,
  toGlobalPaneGeometry,
} from "./layout";

describe("parseLayout", () => {
  test("round-trips a stored layout including 3-state terminal visibility", () => {
    const collapsed = {
      ...DEFAULT_LAYOUT,
      explorer: 300,
      preview: 0.5,
      terminal: 320,
      previewOpen: false,
      terminalState: "collapsed" as const,
    };
    expect(parseLayout(serializeLayout(collapsed))).toEqual(collapsed);

    const hidden = { ...collapsed, terminalState: "hidden" as const };
    expect(parseLayout(serializeLayout(hidden))).toEqual(hidden);
  });

  test("migrates legacy terminalOpen: false to hidden", () => {
    expect(parseLayout('{"terminalOpen":false}').terminalState).toBe("hidden");
    expect(parseLayout('{"terminalOpen":true}').terminalState).toBe("open");
  });

  test("falls back to the default for missing, malformed or hostile input", () => {
    expect(parseLayout(null)).toEqual(DEFAULT_LAYOUT);
    expect(parseLayout("{not json")).toEqual(DEFAULT_LAYOUT);
    expect(parseLayout("42")).toEqual(DEFAULT_LAYOUT);
    expect(parseLayout('{"explorer":"wide","terminalState":"bogus"}')).toEqual(DEFAULT_LAYOUT);
  });

  test("clamps sizes that would hide or swamp a pane", () => {
    const parsed = parseLayout('{"explorer":2,"preview":7,"terminal":-50}');
    expect(parsed.explorer).toBe(LAYOUT_LIMITS.explorerMinPx);
    expect(parsed.preview).toBe(0.9);
    expect(parsed.terminal).toBe(LAYOUT_LIMITS.terminalMinPx);
  });
});

describe("3-state terminal transitions", () => {
  test("chevron toggles open <-> collapsed while sidebar toggle hides/shows completely", () => {
    const collapsed = toggleTerminalCollapsed(DEFAULT_LAYOUT);
    expect(collapsed.terminalState).toBe("collapsed");
    expect(isOpen(collapsed, "terminal")).toBe(true);
    expect(toggleTerminalCollapsed(collapsed).terminalState).toBe("open");

    const hiddenFromCollapsed = setOpen(collapsed, "terminal", false);
    expect(hiddenFromCollapsed.terminalState).toBe("hidden");
    expect(isOpen(hiddenFromCollapsed, "terminal")).toBe(false);

    const reopened = setOpen(hiddenFromCollapsed, "terminal", true);
    expect(reopened.terminalState).toBe("open");
    expect(isOpen(reopened, "terminal")).toBe(true);
  });

  test("round-trips through GlobalPaneGeometry while preserving collapsed state on unchanged close", () => {
    const collapsed = toggleTerminalCollapsed(DEFAULT_LAYOUT);
    const geom = toGlobalPaneGeometry(collapsed);
    expect(geom.terminalOpen).toBe(false);
    expect(
      applyGlobalPaneGeometry(collapsed, { ...geom, explorerWidthPx: 300 }, "explorer", {
        source: "drag",
        dragGrowthPx: 68,
      }),
    ).toEqual({
      ...collapsed,
      explorer: 300,
    });
    expect(
      applyGlobalPaneGeometry(collapsed, { ...geom, terminalOpen: true }, "terminal", {
        source: "drag",
        dragGrowthPx: 140,
      }).terminalState,
    ).toBe("open");
    expect(
      applyGlobalPaneGeometry(collapsed, { ...geom, terminalOpen: false }, "terminal", {
        source: "drag",
        dragGrowthPx: -DRAG_THRESHOLD_PX,
      }).terminalState,
    ).toBe("hidden");
    expect(
      applyGlobalPaneGeometry(collapsed, { ...geom, terminalOpen: false }, "terminal", {
        source: "drag",
        dragGrowthPx: -(DRAG_THRESHOLD_PX - 1),
      }).terminalState,
    ).toBe("collapsed");
    expect(resolveTerminalState("collapsed", false, "terminal", { source: "drag", dragGrowthPx: 0 })).toBe(
      "collapsed",
    );
    expect(applyGlobalPaneGeometry(DEFAULT_LAYOUT, { ...geom, terminalOpen: false }).terminalState).toBe(
      "hidden",
    );
  });
});
