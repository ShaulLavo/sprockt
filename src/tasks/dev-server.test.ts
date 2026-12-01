import { afterEach, describe, expect, test } from "bun:test";
import type { Runtime } from "waffle";
import type { TerminalHandle } from "../terminal/session";
import { createTerminalStore } from "../terminal/store";
import { FakeChannels, FakeLocks } from "../workspace/coordinator-fakes";
import { createDevServer, type DevServer, type DevServerHost } from "./dev-server";

const servers: DevServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.dispose()));
});

function fakeHost(
  filesMap: Readonly<Record<string, string>>,
  shared?: { id: string; tabId: string; locks: FakeLocks; channels: FakeChannels },
) {
  const terminals = createTerminalStore();
  const encoder = new TextEncoder();
  const files: DevServerHost["files"] = {
    async readdir(path) {
      const prefix = path ? `${path}/` : "";
      const entries = new Map<string, "file" | "directory">();
      for (const file of Object.keys(filesMap)) {
        if (!file.startsWith(prefix)) continue;
        const [name, next] = file.slice(prefix.length).split("/");
        if (name) entries.set(name, next === undefined ? "file" : "directory");
      }
      return Array.from(entries, ([name, kind]) => ({ name, kind, path: prefix + name }));
    },
    readBytes: async (path: string) => (path in filesMap ? encoder.encode(filesMap[path]) : undefined),
    subscribe: () => () => {},
    subscribeEdits: () => () => {},
  };
  const runtime = {
    filesystem: {
      resolvePath: async (path: string) =>
        path.endsWith("/node_modules") && "node_modules/.keep" in filesMap
          ? { kind: "directory" }
          : undefined,
    },
  } as unknown as Runtime;
  const portListeners = new Set<Parameters<DevServerHost["preview"]["subscribe"]>[0]>();
  let openPorts: readonly number[] = [];
  const preview: DevServerHost["preview"] = {
    servers: () => openPorts.map((port) => ({ port })),
    subscribe: (listener) => {
      portListeners.add(listener);
      return () => portListeners.delete(listener);
    },
  };
  const locks = shared?.locks ?? new FakeLocks();
  const channels = shared?.channels ?? new FakeChannels();
  return {
    id: shared?.id ?? `test-${crypto.randomUUID()}`,
    runtime,
    shell: {
      wasmUrl: new URL("http://localhost/shell.wasm"),
      workerUrl: new URL("http://localhost/shell.worker.js"),
      cwd: "/workspace",
      env: {},
    },
    files,
    preview,
    readiness: {
      watch(accepted: () => void) {
        queueMicrotask(accepted);
        return { command: (script: string) => script, dispose() {} };
      },
    },
    terminals,
    coordinator: {
      tabId: shared?.tabId,
      locks,
      openChannel: channels.open,
    },
    listen(ports: readonly number[]) {
      openPorts = ports;
      for (const listener of portListeners) listener(preview.servers());
    },
  };
}

function makeFakeHandle(onSubmit: (cmd: string) => Promise<void>): TerminalHandle & { running: boolean } {
  const handle: TerminalHandle & { running: boolean } = {
    running: false,
    lines: () => [],
    size: () => ({ screen: { columns: 80, rows: 24 }, shell: { columns: 80, rows: 24 } }),
    focus: () => {},
    async submit(cmd) {
      handle.running = true;
      try {
        await onSubmit(cmd);
        return 0;
      } finally {
        handle.running = false;
      }
    },
    input: () => {},
    interrupt: () => {},
    isRunning: () => handle.running,
    clear: () => {},
    getSelection: () => undefined,
    paste: () => {},
    dispose: async () => {},
  };
  return handle;
}

const tick = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));

describe("createDevServer terminal lifecycle", () => {
  test("releases lease, reports error, and marks ended when initial dev terminal startup fails", async () => {
    const host = fakeHost({
      "server.ts": "Bun.serve({ port: 3000, fetch: () => new Response('ok') })",
    });
    const server = createDevServer(host);
    servers.push(server);

    const started = await server.start();
    expect(started).toBe(true);
    await tick();

    const devTab = host.terminals.tabs.getSnapshot().tabs.find((tab) => tab.title === "dev");
    expect(devTab).toBeDefined();
    if (!devTab) return;

    // Simulate BrowserSession.create failing before any handle attaches.
    host.terminals.setState(devTab.id, "failed", "Shell WASM fetch failed");
    await tick(30);

    expect(server.status.getSnapshot()).toBe("stopped");
    expect(server.ended.getSnapshot()).toBe(true);
    expect(server.output.getSnapshot()).toContain("Shell WASM fetch failed");
  });

  test("anchors submitted commands to host.shell.cwd and replaces an exited dev terminal on retry", async () => {
    const host = fakeHost({
      "server.ts": "Bun.serve({ port: 3000, fetch: () => new Response('ok') })",
    });
    const server = createDevServer(host);
    servers.push(server);

    const submitted: string[] = [];
    const firstFinish = Promise.withResolvers<void>();
    const secondFinish = Promise.withResolvers<void>();

    await server.start();
    await tick();
    const firstTab = host.terminals.tabs.getSnapshot().tabs.find((tab) => tab.title === "dev");
    expect(firstTab).toBeDefined();
    if (!firstTab) return;

    host.terminals.attach(
      firstTab.id,
      makeFakeHandle(async (cmd) => {
        submitted.push(cmd);
        await firstFinish.promise;
      }),
    );
    await tick();
    expect(submitted).toEqual(["(cd /workspace && bun server.ts)"]);

    // Stop server, then user types `exit` inside that dev tab.
    server.stop();
    firstFinish.resolve();
    await tick(20);
    host.terminals.setState(firstTab.id, "exited");
    await tick();

    // Starting again must create a fresh dev terminal rather than reusing the exited one.
    await server.start();
    await tick();
    const devTabs = host.terminals.tabs.getSnapshot().tabs.filter((tab) => tab.title === "dev");
    expect(devTabs.length).toBe(2);
    const secondTab = devTabs[1];
    expect(secondTab?.id).not.toBe(firstTab.id);
    if (!secondTab) return;

    host.terminals.attach(
      secondTab.id,
      makeFakeHandle(async (cmd) => {
        submitted.push(cmd);
        await secondFinish.promise;
      }),
    );
    await tick();
    expect(submitted).toEqual(["(cd /workspace && bun server.ts)", "(cd /workspace && bun server.ts)"]);
    server.stop();
    secondFinish.resolve();
  });

  test("preserves the selected monorepo target when another tab takes over the lease", async () => {
    const files = {
      "package.json": JSON.stringify({ name: "mono", workspaces: ["apps/*"] }),
      "node_modules/.keep": "",
      "apps/web/package.json": JSON.stringify({
        name: "web",
        scripts: { dev: "vite" },
        devDependencies: { vite: "^6.0.0" },
      }),
      "apps/api/package.json": JSON.stringify({
        name: "api",
        scripts: { dev: "bun server.ts" },
      }),
    };
    const workspaceId = `mono-${crypto.randomUUID()}`;
    const locks = new FakeLocks();
    const channels = new FakeChannels();
    const firstHost = fakeHost(files, { id: workspaceId, tabId: "tab-1", locks, channels });
    const secondHost = fakeHost(files, { id: workspaceId, tabId: "tab-2", locks, channels });

    const first = createDevServer(firstHost);
    const second = createDevServer(secondHost);
    servers.push(first, second);
    await tick();

    // Default target is apps/web:dev (Vite); tab 2 even had an older local Web selection before
    // tab 1 started apps/api:dev — takeover must still adopt API for subsequent Stop -> Start.
    expect(first.defaultTargetId.getSnapshot()).toBe("apps/web:dev");
    expect(second.defaultTargetId.getSnapshot()).toBe("apps/web:dev");
    second.selectTarget("apps/web:dev");
    first.selectTarget("apps/api:dev");

    const submittedFirst: string[] = [];
    const submittedSecond: string[] = [];
    const firstFinish = Promise.withResolvers<void>();
    const secondFinish = Promise.withResolvers<void>();

    await first.start();
    await tick();
    const firstTab = firstHost.terminals.tabs.getSnapshot().tabs.find((tab) => tab.title === "dev");
    expect(firstTab).toBeDefined();
    if (!firstTab) return;
    firstHost.terminals.attach(
      firstTab.id,
      makeFakeHandle(async (cmd) => {
        submittedFirst.push(cmd);
        await firstFinish.promise;
      }),
    );
    firstHost.listen([3102]);
    await tick(25);

    expect(submittedFirst).toEqual(["(cd /workspace && (cd apps/api && bun run dev))"]);
    expect(second.remoteTargetId.getSnapshot()).toBe("apps/api:dev");
    expect(second.remotePorts.getSnapshot()).toEqual([3102]);

    // Closing tab 1 hands the lease to tab 2, which must restart apps/api:dev, not apps/web:dev.
    firstFinish.resolve();
    await first.dispose();
    await tick(25);

    const secondTab = secondHost.terminals.tabs.getSnapshot().tabs.find((tab) => tab.title === "dev");
    expect(secondTab).toBeDefined();
    if (!secondTab) return;
    let activeSecondFinish = secondFinish;
    secondHost.terminals.attach(
      secondTab.id,
      makeFakeHandle(async (cmd) => {
        submittedSecond.push(cmd);
        await activeSecondFinish.promise;
      }),
    );
    await tick(25);

    expect(second.owned.getSnapshot()).toBe(true);
    expect(second.runningTargetId.getSnapshot()).toBe("apps/api:dev");
    expect(second.selectedTargetId.getSnapshot()).toBe("apps/api:dev");
    expect(submittedSecond).toEqual(["(cd /workspace && (cd apps/api && bun run dev))"]);

    // Stopping and starting again in the successor tab preserves the inherited API app.
    second.stop();
    activeSecondFinish.resolve();
    await tick(25);
    expect(second.runningTargetId.getSnapshot()).toBeUndefined();
    expect(second.selectedTargetId.getSnapshot()).toBe("apps/api:dev");

    const thirdFinish = Promise.withResolvers<void>();
    activeSecondFinish = thirdFinish;
    await second.start();
    await tick(25);
    expect(submittedSecond).toEqual([
      "(cd /workspace && (cd apps/api && bun run dev))",
      "(cd /workspace && (cd apps/api && bun run dev))",
    ]);
    expect(second.runningTargetId.getSnapshot()).toBe("apps/api:dev");
    second.stop();
    thirdFinish.resolve();
  });

  test("canceled takeover lookup never overwrites a user's newly selected target", async () => {
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ name: "mono", workspaces: ["apps/*"] }),
      "node_modules/.keep": "",
      "apps/web/package.json": JSON.stringify({
        name: "web",
        scripts: { dev: "vite" },
        devDependencies: { vite: "^6.0.0" },
      }),
      "apps/api/package.json": JSON.stringify({
        name: "api",
        scripts: { dev: "bun server.ts" },
      }),
    };
    const workspaceId = `mono-race-${crypto.randomUUID()}`;
    const locks = new FakeLocks();
    const channels = new FakeChannels();
    const firstHost = fakeHost(files, { id: workspaceId, tabId: "tab-1", locks, channels });
    const secondHost = fakeHost(files, { id: workspaceId, tabId: "tab-2", locks, channels });

    const first = createDevServer(firstHost);
    const second = createDevServer(secondHost);
    servers.push(first, second);
    await tick();

    // Tab 1 starts API.
    first.selectTarget("apps/api:dev");
    const firstFinish = Promise.withResolvers<void>();
    await first.start();
    await tick();
    const firstTab = firstHost.terminals.tabs.getSnapshot().tabs.find((tab) => tab.title === "dev");
    if (!firstTab) throw new Error("missing first dev tab");
    firstHost.terminals.attach(
      firstTab.id,
      makeFakeHandle(async () => firstFinish.promise),
    );
    firstHost.listen([3102]);
    await tick(25);
    expect(second.remoteTargetId.getSnapshot()).toBe("apps/api:dev");

    // Gate Tab 2's takeover lookup so we can cancel it before it resolves.
    const takeoverListGate = Promise.withResolvers<void>();
    let rootReads = 0;
    const original = secondHost.files.readdir;
    secondHost.files.readdir = async (path) => {
      if (path === "") {
        rootReads += 1;
        if (rootReads === 1) await takeoverListGate.promise;
      }
      return original(path);
    };

    // Tab 1 closes -> Tab 2 starts takeover lookup for API (now blocked on takeoverListGate).
    firstFinish.resolve();
    await first.dispose();
    await tick(15);
    expect(rootReads).toBe(1);

    // User cancels takeover in Tab 2 by selecting Web, stopping, and starting fresh.
    second.selectTarget("apps/web:dev");
    second.stop();
    const restartPromise = second.start();
    // Resolve the canceled takeover lookup FIRST; it must not clobber selectedTargetId.
    takeoverListGate.resolve();
    await restartPromise;
    await tick(25);

    const submittedSecond: string[] = [];
    const secondFinish = Promise.withResolvers<void>();
    const secondTab = secondHost.terminals.tabs.getSnapshot().tabs.find((tab) => tab.title === "dev");
    expect(secondTab).toBeDefined();
    if (!secondTab) return;
    secondHost.terminals.attach(
      secondTab.id,
      makeFakeHandle(async (cmd) => {
        submittedSecond.push(cmd);
        await secondFinish.promise;
      }),
    );
    await tick(25);

    expect(second.selectedTargetId.getSnapshot()).toBe("apps/web:dev");
    expect(second.runningTargetId.getSnapshot()).toBe("apps/web:dev");
    expect(submittedSecond).toEqual(["(cd /workspace && (cd apps/web && bun run dev))"]);
    second.stop();
    secondFinish.resolve();
  });

  test("keeps runningTargetId stable when background edits change defaultTargetId mid-run", async () => {
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ name: "mono", workspaces: ["apps/*"] }),
      "node_modules/.keep": "",
      "apps/api/package.json": JSON.stringify({ name: "api", scripts: { dev: "bun server.ts" } }),
      "apps/web/package.json": JSON.stringify({ name: "web", scripts: { dev: "bun server.ts" } }),
    };
    const changeListeners = new Set<(change: { readonly paths: readonly string[] }) => void>();
    const host = fakeHost(files);
    (
      host.files as { subscribe: (fn: (change: { readonly paths: readonly string[] }) => void) => () => void }
    ).subscribe = (fn) => {
      changeListeners.add(fn);
      return () => changeListeners.delete(fn);
    };

    const server = createDevServer(host);
    servers.push(server);
    await tick();
    expect(server.defaultTargetId.getSnapshot()).toBe("apps/api:dev");

    // Default start (selectedTargetId remains undefined) runs API.
    const finish = Promise.withResolvers<void>();
    await server.start();
    await tick();
    const devTab = host.terminals.tabs.getSnapshot().tabs.find((tab) => tab.title === "dev");
    if (!devTab) throw new Error("missing dev tab");
    host.terminals.attach(
      devTab.id,
      makeFakeHandle(async () => finish.promise),
    );
    await tick();
    expect(server.runningTargetId.getSnapshot()).toBe("apps/api:dev");

    // Background edit promotes Web to Vite -> defaultTargetId changes, runningTargetId stays API.
    files["apps/web/package.json"] = JSON.stringify({
      name: "web",
      scripts: { dev: "vite" },
      devDependencies: { vite: "^6.0.0" },
    });
    for (const listener of changeListeners) listener({ paths: ["apps/web/package.json"] });
    await tick(25);

    expect(server.defaultTargetId.getSnapshot()).toBe("apps/web:dev");
    expect(server.runningTargetId.getSnapshot()).toBe("apps/api:dev");

    server.stop();
    finish.resolve();
    await tick();
    expect(server.runningTargetId.getSnapshot()).toBeUndefined();
  });

  test("does not submit a dev command if Stop runs after handle attaches and before continuation resumes", async () => {
    const host = fakeHost({
      "server.ts": "Bun.serve({ port: 3000, fetch: () => new Response('ok') })",
    });
    const server = createDevServer(host);
    servers.push(server);

    const submitted: string[] = [];
    await server.start();
    await tick();
    const devTab = host.terminals.tabs.getSnapshot().tabs.find((tab) => tab.title === "dev");
    expect(devTab).toBeDefined();
    if (!devTab) return;

    // Attach resolves waitForHandle, then Stop aborts the lease before the microtask resumes.
    host.terminals.attach(
      devTab.id,
      makeFakeHandle(async (cmd) => {
        submitted.push(cmd);
      }),
    );
    server.stop();
    await tick(25);

    expect(submitted).toEqual([]);
    expect(server.status.getSnapshot()).toBe("stopped");
  });

  test("preserves selected app on takeover even when owner closes during terminal startup", async () => {
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ name: "mono", workspaces: ["apps/*"] }),
      "node_modules/.keep": "",
      "apps/web/package.json": JSON.stringify({
        name: "web",
        scripts: { dev: "vite" },
        devDependencies: { vite: "^6.0.0" },
      }),
      "apps/api/package.json": JSON.stringify({
        name: "api",
        scripts: { start: "bun server.ts" },
      }),
    };
    const workspaceId = `mono-early-close-${crypto.randomUUID()}`;
    const locks = new FakeLocks();
    const channels = new FakeChannels();
    const firstHost = fakeHost(files, { id: workspaceId, tabId: "tab-1", locks, channels });
    const secondHost = fakeHost(files, { id: workspaceId, tabId: "tab-2", locks, channels });

    const first = createDevServer(firstHost);
    const second = createDevServer(secondHost);
    servers.push(first, second);
    await tick();

    first.selectTarget("apps/api:start");
    await first.start();
    await tick(20);

    // Owner is still waiting for its terminal handle (never attached), yet follower already knows the target.
    expect(second.remoteTargetId.getSnapshot()).toBe("apps/api:start");

    await first.dispose();
    await tick(25);

    const submittedSecond: string[] = [];
    const secondFinish = Promise.withResolvers<void>();
    const secondTab = secondHost.terminals.tabs.getSnapshot().tabs.find((tab) => tab.title === "dev");
    expect(secondTab).toBeDefined();
    if (!secondTab) return;
    secondHost.terminals.attach(
      secondTab.id,
      makeFakeHandle(async (cmd) => {
        submittedSecond.push(cmd);
        await secondFinish.promise;
      }),
    );
    await tick(25);

    expect(submittedSecond).toEqual(["(cd /workspace && (cd apps/api && bun run start))"]);
    expect(second.runningTargetId.getSnapshot()).toBe("apps/api:start");
    expect(second.selectedTargetId.getSnapshot()).toBe("apps/api:start");
    second.stop();
    secondFinish.resolve();
  });
});
