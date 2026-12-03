import { afterEach, describe, expect, test } from "bun:test";
import type { SessionOptions } from "bash-web/session";
import type { Runtime } from "@waffle-os/runtime";
import { createTerminalStore, type ManagedBrowserSession } from "../terminal/store";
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

function fakeHost(filesMap: Readonly<Record<string, string>>) {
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
  return {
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

  test("runs the selected monorepo target and keeps it across stop and start", async () => {
    const files = {
      "package.json": JSON.stringify({ name: "mono", workspaces: ["apps/*"] }),
      "node_modules/.keep": "",
      "apps/web/package.json": JSON.stringify({
        name: "web",
        scripts: { dev: "vite" },
        devDependencies: { vite: "^6.0.0" },
      }),
      "apps/api/package.json": JSON.stringify({ name: "api", scripts: { dev: "bun server.ts" } }),
    };
    const host = fakeHost(files);
    const server = createDevServer(host);
    servers.push(server);
    await tick();
    expect(server.defaultTargetId.getSnapshot()).toBe("apps/web:dev");
    server.selectTarget("apps/api:dev");

    const submitted: string[] = [];
    const firstFinish = Promise.withResolvers<void>();
    await server.start();
    await tick();
    host.shells[0]!.resolve(async (cmd) => {
      submitted.push(cmd);
      await firstFinish.promise;
    });
    host.listen([3102]);
    await tick(25);
    expect(server.status.getSnapshot()).toBe("running");
    expect(server.runningTargetId.getSnapshot()).toBe("apps/api:dev");

    server.stop();
    firstFinish.resolve();
    await tick(25);
    expect(server.status.getSnapshot()).toBe("stopped");
    expect(server.runningTargetId.getSnapshot()).toBeUndefined();
    expect(server.selectedTargetId.getSnapshot()).toBe("apps/api:dev");

    const secondFinish = Promise.withResolvers<void>();
    await server.start();
    await tick();
    host.shells[0]!.resolve(async (cmd) => {
      submitted.push(cmd);
      await secondFinish.promise;
    });
    await tick(25);
    const api = "(cd /workspace && (cd apps/api && bun run dev))";
    expect(submitted.at(-1)).toBe(api);
    expect(new Set(submitted)).toEqual(new Set([api]));
    server.stop();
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
});
