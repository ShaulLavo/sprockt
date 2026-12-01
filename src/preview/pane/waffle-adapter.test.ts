import { describe, expect, it } from "bun:test";
import type { PreviewFrameEvent } from "@shaulavo/workbench/core";
import type { PreviewLocationReport, PreviewServer, PreviewTransport } from "../transport";
import { createWafflePreviewAdapter } from "./waffle-adapter";

function createFakeTransport() {
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  let currentServers: readonly PreviewServer[] = [];
  const serverListeners = new Set<(servers: readonly PreviewServer[]) => void>();
  let messageListener: ((report: PreviewLocationReport) => void) | undefined;

  const transport: PreviewTransport = {
    kind: "isolated",
    serverEnv: {},
    whenReady: () => ready,
    register: () => {},
    unregister: () => {},
    servers: () => currentServers,
    subscribe(listener) {
      serverListeners.add(listener);
      return () => serverListeners.delete(listener);
    },
    frameUrl: (port, path) => `http://ws1-${port}-pv.localhost:4173${path}`,
    tabUrl: (port, path) =>
      `http://localhost:4173/preview-frame?url=${encodeURIComponent(`http://ws1-${port}-pv.localhost:4173${path}`)}`,
    locate(href) {
      const match = /^http:\/\/ws1-(\d+)-pv\.localhost:4173(\/.*)$/.exec(href);
      if (!match?.[1] || !match[2]) return undefined;
      return { port: Number(match[1]), path: match[2] };
    },
    watch(_frame, listener) {
      messageListener = listener;
      return () => {
        if (messageListener === listener) messageListener = undefined;
      };
    },
    dispose: async () => {},
  };

  return {
    transport,
    resolveReady,
    setServers(next: readonly PreviewServer[]) {
      currentServers = next;
      for (const listener of serverListeners) listener(next);
    },
    emitMessage: (report: PreviewLocationReport) => messageListener?.(report),
  };
}

describe("createWafflePreviewAdapter", () => {
  it("gates server emission until whenReady resolves and merges remote ports sorted", async () => {
    const fake = createFakeTransport();
    const adapter = createWafflePreviewAdapter(fake.transport);
    const changes: number[] = [];
    const unsub = adapter.servers.subscribe(() => changes.push(adapter.servers.getSnapshot().length));

    fake.setServers([{ port: 5173, label: "vite" }]);
    adapter.setRemotePorts([3000]);
    expect(adapter.servers.getSnapshot()).toEqual([]);

    fake.resolveReady();
    await adapter.whenReady();
    expect(adapter.servers.getSnapshot()).toEqual([{ port: 3000 }, { port: 5173, label: "vite" }]);
    expect(changes).toEqual([2]);

    unsub();
    adapter.dispose();
  });

  it("drives frame navigation, location reports, and fragment-stripping reload on isolated origins", async () => {
    const fake = createFakeTransport();
    fake.resolveReady();
    const adapter = createWafflePreviewAdapter(fake.transport);
    await adapter.whenReady();

    const fakeFrame = {
      src: "http://ws1-3000-pv.localhost:4173/",
    } as unknown as HTMLIFrameElement;

    const events: PreviewFrameEvent[] = [];
    const controller = adapter.attachFrame(fakeFrame, 3000, (event) => events.push(event));

    controller.onFrameLoad();
    expect(events.at(-1)).toEqual({
      type: "snapshot",
      snapshot: {
        location: { port: 3000, path: "/" },
        documentGeneration: 1,
        status: "bridgeless",
        canGoBack: false,
        canGoForward: false,
      },
    });

    controller.navigate("/about#team");
    expect(fakeFrame.src).toBe("http://ws1-3000-pv.localhost:4173/about#team");
    controller.reload();
    expect(fakeFrame.src).toBe("http://ws1-3000-pv.localhost:4173/about");
    expect(events.at(-1)).toEqual({
      type: "snapshot",
      snapshot: {
        location: { port: 3000, path: "/about" },
        documentGeneration: 1,
        status: "pending",
        canGoBack: true,
        canGoForward: false,
      },
    });

    fake.emitMessage({
      href: "http://ws1-3000-pv.localhost:4173/pushed?x=1",
      title: "Pushed",
    });
    expect(events.slice(-2)).toEqual([
      {
        type: "snapshot",
        snapshot: {
          location: { port: 3000, path: "/pushed?x=1" },
          documentGeneration: 1,
          status: "bridgeless",
          canGoBack: true,
          canGoForward: false,
        },
      },
      { type: "title", title: "Pushed" },
    ]);

    controller.dispose();
    adapter.dispose();
  });
});
