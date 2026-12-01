// Adapts Sprockt's isolated PreviewTransport + remote dev-server ports onto
// @shaulavo/workbench/core's PreviewAdapter and PreviewFrameController.
import type {
  PreviewAdapter,
  PreviewFrameController,
  PreviewFrameEvent,
  PreviewServerInfo,
  Subscribable,
} from "@shaulavo/workbench/core";
import { normalizePreviewPath } from "../paths";
import { listedPorts } from "./server-status";
import type { PreviewLocationReport, PreviewServer, PreviewTransport } from "../transport";

function withoutFragment(path: string): string {
  const hash = path.indexOf("#");
  return hash === -1 ? path : path.slice(0, hash) || "/";
}

function sameServerList(a: readonly PreviewServerInfo[], b: readonly PreviewServerInfo[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]?.port !== b[i]?.port || a[i]?.label !== b[i]?.label) return false;
  }
  return true;
}

export interface WafflePreviewAdapter extends PreviewAdapter {
  setRemotePorts(ports: readonly number[]): void;
  dispose(): void;
}

export function createWafflePreviewAdapter(preview: PreviewTransport): WafflePreviewAdapter {
  let localServers: readonly PreviewServer[] = preview.servers();
  let remotePorts: readonly number[] = [];
  let usable = preview.kind === "none";
  let snapshot: readonly PreviewServerInfo[] = [];
  const listeners = new Set<() => void>();

  function computeServers(): readonly PreviewServerInfo[] {
    if (!usable) return [];
    const labelByPort = new Map<number, string | undefined>();
    for (const srv of localServers) labelByPort.set(srv.port, srv.label);
    return listedPorts(
      localServers.map((srv) => srv.port),
      remotePorts,
    ).map((port) => {
      const label = labelByPort.get(port);
      return label ? { port, label } : { port };
    });
  }

  function emitServers(): void {
    const next = computeServers();
    if (sameServerList(snapshot, next)) return;
    snapshot = next;
    for (const listener of listeners) listener();
  }

  const readyPromise = (async () => {
    await preview.whenReady();
    usable = true;
    emitServers();
  })();
  // Prevent unhandled rejection when transport is unavailable; PreviewPane handles rejection via whenReady().
  void readyPromise.catch(() => {});

  const stopPreviewSub = preview.subscribe((next) => {
    localServers = next;
    emitServers();
  });

  const servers: Subscribable<readonly PreviewServerInfo[]> = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  function attachFrame(
    frame: HTMLIFrameElement,
    port: number,
    onEvent: (event: PreviewFrameEvent) => void,
    options?: { readonly initialPath?: string },
  ): PreviewFrameController {
    let disposed = false;
    let documentGeneration = 0;
    let currentPath = normalizePreviewPath(options?.initialPath ?? "/");
    let history: string[] = [currentPath];
    let historyIndex = 0;

    function emitSnapshot(status: "pending" | "bridgeless"): void {
      onEvent({
        type: "snapshot",
        snapshot: {
          location: { port, path: currentPath },
          documentGeneration,
          status,
          canGoBack: historyIndex > 0,
          canGoForward: historyIndex < history.length - 1,
        },
      });
    }

    const handleMessage = (report: PreviewLocationReport): void => {
      if (disposed) return;
      const place = preview.locate(report.href);
      if (!place || place.port !== port) return;
      if (place.path !== currentPath) {
        currentPath = place.path;
        history = history.slice(0, historyIndex + 1).concat([currentPath]);
        historyIndex = history.length - 1;
      }
      emitSnapshot("bridgeless");
      if (report.title) onEvent({ type: "title", title: report.title });
    };

    const stopWatch = preview.watch(frame, handleMessage);

    function loadPath(rawPath: string): void {
      if (disposed) return;
      const target = normalizePreviewPath(rawPath);
      if (target !== currentPath) {
        currentPath = target;
        history = history.slice(0, historyIndex + 1).concat([currentPath]);
        historyIndex = history.length - 1;
      }
      frame.src = preview.frameUrl(port, target);
      emitSnapshot("pending");
    }

    return {
      onFrameLoad() {
        if (disposed) return;
        documentGeneration += 1;
        emitSnapshot("bridgeless");
      },
      navigate: loadPath,
      reload() {
        if (disposed) return;
        // Strip any #fragment so reassigning frame.src performs a real reload, replacing the
        // current history entry in place so Back returns to the previous page.
        const target = withoutFragment(currentPath);
        currentPath = target;
        history[historyIndex] = target;
        frame.src = preview.frameUrl(port, target);
        emitSnapshot("pending");
      },
      back() {
        if (disposed || historyIndex <= 0) return;
        historyIndex -= 1;
        currentPath = history[historyIndex] ?? currentPath;
        frame.src = preview.frameUrl(port, currentPath);
        emitSnapshot("pending");
      },
      forward() {
        if (disposed || historyIndex >= history.length - 1) return;
        historyIndex += 1;
        currentPath = history[historyIndex] ?? currentPath;
        frame.src = preview.frameUrl(port, currentPath);
        emitSnapshot("pending");
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        stopWatch();
      },
    };
  }

  return {
    kind: preview.kind,
    servers,
    whenReady: () => readyPromise,
    frameUrl: (port, path) => preview.frameUrl(port, normalizePreviewPath(path)),
    tabUrl: (port, path) => preview.tabUrl(port, normalizePreviewPath(path)),
    locate: (href) => preview.locate(href),
    attachFrame,
    setRemotePorts(next) {
      remotePorts = next;
      emitServers();
    },
    dispose() {
      stopPreviewSub();
      listeners.clear();
    },
  };
}
