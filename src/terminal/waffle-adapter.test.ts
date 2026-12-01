import { describe, expect, it } from "bun:test";
import { createSubscribable } from "@shaulavo/workbench/core";
import type { WorkspaceSession } from "../workspace/session";
import { createTerminalStore } from "./store";
import {
  createSprocktTerminalThemeSubscribable,
  createWaffleTerminalBridge,
  normalizeTerminalLinkPath,
} from "./waffle-adapter";

describe("normalizeTerminalLinkPath", () => {
  it("normalizes project-relative, dot-relative, and /workspace paths", () => {
    expect(normalizeTerminalLinkPath("src/App.tsx")).toBe("src/App.tsx");
    expect(normalizeTerminalLinkPath("./src/App.tsx")).toBe("src/App.tsx");
    expect(normalizeTerminalLinkPath("././Makefile")).toBe("Makefile");
    expect(normalizeTerminalLinkPath("/workspace/src/App.tsx")).toBe("src/App.tsx");
    expect(normalizeTerminalLinkPath("/workspace/Makefile")).toBe("Makefile");
  });

  it("rejects paths outside the project, traversals, directories, and empty strings", () => {
    expect(normalizeTerminalLinkPath("")).toBeUndefined();
    expect(normalizeTerminalLinkPath("/workspace")).toBeUndefined();
    expect(normalizeTerminalLinkPath("/workspace/")).toBeUndefined();
    expect(normalizeTerminalLinkPath("/etc/passwd")).toBeUndefined();
    expect(normalizeTerminalLinkPath("../outside.ts")).toBeUndefined();
    expect(normalizeTerminalLinkPath("src/../outside.ts")).toBeUndefined();
    expect(normalizeTerminalLinkPath("src/./App.tsx")).toBeUndefined();
    expect(normalizeTerminalLinkPath("src/")).toBeUndefined();
  });
});

describe("createWaffleTerminalBridge split wiring", () => {
  it("notifies activeId, splitId, and splitPair across split, focus switch, and unsplit", () => {
    const terminals = createTerminalStore();
    const t1 = terminals.create();
    const workspace = { terminals } as unknown as WorkspaceSession;
    const { adapter } = createWaffleTerminalBridge(workspace);

    const activeChanges: Array<string | undefined> = [];
    const splitChanges: Array<string | undefined> = [];
    const pairChanges: Array<readonly [string, string] | undefined> = [];

    const unsubSessions = adapter.sessions.subscribe(() => {
      // Simulate sibling snapshot reads during flush.
      void adapter.activeId.getSnapshot();
      void adapter.splitId.getSnapshot();
      void adapter.splitPair?.getSnapshot();
    });
    const unsubActive = adapter.activeId.subscribe(() => activeChanges.push(adapter.activeId.getSnapshot()));
    const unsubSplit = adapter.splitId.subscribe(() => splitChanges.push(adapter.splitId.getSnapshot()));
    const unsubPair = adapter.splitPair?.subscribe(() => pairChanges.push(adapter.splitPair?.getSnapshot()));

    adapter.toggleSplit();
    const t2 = adapter.splitId.getSnapshot();
    expect(t2).toBeDefined();
    expect(t2).not.toBe(t1);
    expect(activeChanges).toEqual([t2]);
    expect(splitChanges).toEqual([t2]);
    expect(pairChanges).toEqual([[t1, t2!]]);

    // Selecting left half keeps the split pair and moves focus to left.
    adapter.selectSession(t1);
    expect(adapter.activeId.getSnapshot()).toBe(t1);
    expect(adapter.splitPair?.getSnapshot()).toEqual([t1, t2!]);
    expect(activeChanges).toEqual([t2, t1]);
    expect(pairChanges).toEqual([[t1, t2!]]);

    // Unsplitting clears splitId and splitPair while keeping the focused left tab active.
    adapter.toggleSplit();
    expect(adapter.activeId.getSnapshot()).toBe(t1);
    expect(adapter.splitId.getSnapshot()).toBeUndefined();
    expect(adapter.splitPair?.getSnapshot()).toBeUndefined();
    expect(splitChanges).toEqual([t2, undefined]);
    expect(pairChanges).toEqual([[t1, t2!], undefined]);

    unsubSessions();
    unsubActive();
    unsubSplit();
    unsubPair?.();
  });

  it("settles only the failing session's waitForHandle when renderer init fails while another tab is starting", async () => {
    const terminals = createTerminalStore();
    const bashId = terminals.create();
    const devId = terminals.create({ title: "dev", named: true });
    // Focus bash while both bash and dev are still starting.
    terminals.select(bashId);
    const workspace = { terminals } as unknown as WorkspaceSession;
    const bridge = createWaffleTerminalBridge(workspace);

    const waited = terminals.waitForHandle(devId);
    bridge.reportRendererError(devId, "WebGPU adapter unavailable", new Error("WebGPU adapter unavailable"));

    expect(await waited).toEqual({
      ok: false,
      reason: "failed",
      message: "WebGPU adapter unavailable",
    });
    expect(terminals.stateOf(devId)).toBe("failed");
    expect(terminals.stateOf(bashId)).toBe("starting");
  });

  it("notifies every mounted subscriber when the shared terminal theme scheme changes", () => {
    const prevDocument = globalThis.document;
    const prevGetComputedStyle = globalThis.getComputedStyle;
    const fakeProbe = {
      style: { cssText: "", colorScheme: "", color: "" },
      remove() {},
    };
    Object.assign(globalThis, {
      document: {
        createElement: () => fakeProbe,
        body: { append() {} },
      },
      getComputedStyle: () => ({
        get color() {
          return fakeProbe.style.colorScheme === "dark" ? "rgb(255, 255, 255)" : "rgb(0, 0, 0)";
        },
      }),
    });
    try {
      const scheme = createSubscribable<"light" | "dark">("light");
      const theme = createSprocktTerminalThemeSubscribable(scheme);
      const firstSchemes: Array<"light" | "dark" | undefined> = [];
      const secondSchemes: Array<"light" | "dark" | undefined> = [];
      const unsubFirst = theme.subscribe(() => firstSchemes.push(theme.getSnapshot().colorScheme));
      const unsubSecond = theme.subscribe(() => secondSchemes.push(theme.getSnapshot().colorScheme));

      scheme.set("dark");
      expect(firstSchemes).toEqual(["dark"]);
      expect(secondSchemes).toEqual(["dark"]);

      scheme.set("light");
      expect(firstSchemes).toEqual(["dark", "light"]);
      expect(secondSchemes).toEqual(["dark", "light"]);

      unsubFirst();
      unsubSecond();
    } finally {
      Object.assign(globalThis, { document: prevDocument, getComputedStyle: prevGetComputedStyle });
    }
  });
});
