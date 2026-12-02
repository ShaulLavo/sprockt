import { afterEach, describe, expect, test } from "bun:test";
import type { SessionOptions } from "bash-web/session";
import type { Runtime } from "@waffle-os/runtime";
import { createTerminalStore, type ManagedBrowserSession } from "../terminal/store";
import { FakeChannels, FakeLocks } from "../workspace/coordinator-fakes";
import { createDevServer, type DevServer, type DevServerHost } from "./dev-server";

const servers: DevServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.dispose()));
});

interface FakeShellController {
  readonly options: SessionOptions;
  resolve(onSubmit?: (cmd: string) => Promise<void>): void;
  reject(error: Error): void;
  exit(): void;
}

function fakeHost(
  filesMap: Readonly<Record<string, string>>,
  shared?: { id: string; tabId: string; locks: FakeLocks; channels: FakeChannels },
) {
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
  const shell = {
    wasmUrl: new URL("http://localhost/shell.wasm"),
    workerUrl: new URL("http://localhost/shell.worker.js"),
    cwd: "/workspace",
    env: {},
  };

  const shells: FakeShellController[] = [];
  const terminals = createTerminalStore({
    runtime,
    shell,
    createSession(options) {
      const boot = Promise.withResolvers<ManagedBrowserSession>();
      const controller: FakeShellController = {
        options,
        resolve(onSubmit = async () => {}) {
          let running = false;
          boot.resolve({
            lastExit: 0,
            get running() {
              return running;
            },
            async submit(cmd) {
              running = true;
              try {
                await onSubmit(cmd);
              } finally {
                running = false;
              }
            },
            input: () => {},
            interrupt: () => {},
            resize: () => {},
            markRendered: () => {},
            dispose: async () => {},
          });
        },
        reject(error) {
          boot.reject(error);
        },
        exit() {
          options.onState?.("exited");
        },
      };
      shells.push(controller);
      return boot.promise;
    },
  });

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
    shell,
    files,
    preview,
    readiness: {
      watch(accepted: () => void) {
        queueMicrotask(accepted);
        return { command: (script: string) => script, dispose() {} };
      },
    },
    terminals,
    shells,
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

    // Simulate BrowserSession.create failing before the workspace-owned process boots.
    host.shells[0]!.reject(new Error("Shell WASM fetch failed"));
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

    host.shells[0]!.resolve(async (cmd) => {
      submitted.push(cmd);
      await firstFinish.promise;
    });
    await tick();
    expect(submitted).toEqual(["(cd /workspace && bun server.ts)"]);

    // Stop server, then user types `exit` inside that dev tab.
    server.stop();
    firstFinish.resolve();
    await tick(20);
    host.shells[0]!.exit();
    await tick();

    // Starting again must create a fresh dev terminal rather than reusing the exited one.
    await server.start();
    await tick();
    const devTabs = host.terminals.tabs.getSnapshot().tabs.filter((tab) => tab.title === "dev");
    expect(devTabs.length).toBe(2);
    const secondTab = devTabs[1];
    expect(secondTab?.id).not.toBe(firstTab.id);
    if (!secondTab) return;

    host.shells[1]!.resolve(async (cmd) => {
      submitted.push(cmd);
      await secondFinish.promise;
    });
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
    firstHost.shells[0]!.resolve(async (cmd) => {
      submittedFirst.push(cmd);
      await firstFinish.promise;
    });
    firstHost.listen([3102]);
    await tick(25);

    expect(submittedFirst).toEqual(["(cd /workspace && (cd apps/api && bun run dev))"]);
    expect(second.remoteTargetId.getSnapshot()).toBe("apps/api:dev");
    expect(second.remotePorts.getSnapshot()).toEqual([3102]);

    // Closing tab 1 hands the lease to tab 2, which must restart apps/api:dev, not apps/web:dev.
    firstFinish.resolve();
    await first.dispose();
    await tick(25);

    let activeSecondFinish = secondFinish;
    secondHost.shells[0]!.resolve(async (cmd) => {
      submittedSecond.push(cmd);
      await activeSecondFinish.promise;
    });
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

    first.selectTarget("apps/api:dev");
    const firstFinish = Promise.withResolvers<void>();
    await first.start();
    await tick();
    firstHost.shells[0]!.resolve(async () => firstFinish.promise);
    firstHost.listen([3102]);
    await tick(25);
    expect(second.remoteTargetId.getSnapshot()).toBe("apps/api:dev");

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

    firstFinish.resolve();
    await first.dispose();
    await tick(15);
    expect(rootReads).toBe(1);

    second.selectTarget("apps/web:dev");
    second.stop();
    const restartPromise = second.start();
    takeoverListGate.resolve();
    await restartPromise;
    await tick(25);

    const submittedSecond: string[] = [];
    const secondFinish = Promise.withResolvers<void>();
    secondHost.shells[0]!.resolve(async (cmd) => {
      submittedSecond.push(cmd);
      await secondFinish.promise;
    });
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

    const finish = Promise.withResolvers<void>();
    await server.start();
    await tick();
    host.shells[0]!.resolve(async () => finish.promise);
    await tick();
    expect(server.runningTargetId.getSnapshot()).toBe("apps/api:dev");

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

  test("does not submit a dev command if Stop runs after process boots and before continuation resumes", async () => {
    const host = fakeHost({
      "server.ts": "Bun.serve({ port: 3000, fetch: () => new Response('ok') })",
    });
    const server = createDevServer(host);
    servers.push(server);

    const submitted: string[] = [];
    await server.start();
    await tick();

    // Boot resolves waitForProcess, then Stop aborts the lease before the microtask resumes.
    host.shells[0]!.resolve(async (cmd) => {
      submitted.push(cmd);
    });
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

    expect(second.remoteTargetId.getSnapshot()).toBe("apps/api:start");

    await first.dispose();
    await tick(25);

    const submittedSecond: string[] = [];
    const secondFinish = Promise.withResolvers<void>();
    secondHost.shells[0]!.resolve(async (cmd) => {
      submittedSecond.push(cmd);
      await secondFinish.promise;
    });
    await tick(25);

    expect(submittedSecond).toEqual(["(cd /workspace && (cd apps/api && bun run start))"]);
    expect(second.runningTargetId.getSnapshot()).toBe("apps/api:start");
    expect(second.selectedTargetId.getSnapshot()).toBe("apps/api:start");
    second.stop();
    secondFinish.resolve();
  });
});
