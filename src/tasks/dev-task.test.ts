import { expect, test } from "bun:test";
import { createDevTask, type DevServerStatus, type ServerProcess } from "./dev-task";

interface FakeProcess extends ServerProcess {
  becomeReady(): void;
  end(): void;
  readonly stops: number;
}

function fakeProcess(): FakeProcess {
  const ready = Promise.withResolvers<boolean>();
  const exited = Promise.withResolvers<void>();
  let stops = 0;
  return {
    command: "bun dev",
    ready: ready.promise,
    exited: exited.promise,
    stop() {
      stops += 1;
      ready.resolve(false);
      exited.resolve();
    },
    becomeReady: () => ready.resolve(true),
    end: () => exited.resolve(),
    get stops() {
      return stops;
    },
  };
}

function harness(command: () => Promise<string | undefined> = async () => "bun dev") {
  let ports: readonly number[] = [];
  const portListeners = new Set<() => void>();
  const spawned: FakeProcess[] = [];
  const errors: unknown[] = [];
  const statuses: DevServerStatus[] = [];
  const task = createDevTask<string>({
    ports: {
      current: () => ports,
      subscribe(listener) {
        portListeners.add(listener);
        return () => portListeners.delete(listener);
      },
    },
    command,
    async spawn() {
      const process = fakeProcess();
      spawned.push(process);
      return process;
    },
    onError: (error) => errors.push(error),
  });
  task.subscribe((status) => statuses.push(status));
  const listen = (next: readonly number[]) => {
    ports = next;
    for (const listener of portListeners) listener();
  };
  return { task, spawned, errors, statuses, listen };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a start is starting until the process is ready and a port listens", async () => {
  const { task, spawned, listen } = harness();
  expect(await task.start()).toBe(true);
  expect(task.status()).toBe("starting");
  await settle();
  spawned[0]!.becomeReady();
  await settle();
  expect(task.status()).toBe("starting");
  listen([5173]);
  expect(task.status()).toBe("running");
});

test("two starts share one process", async () => {
  const { task, spawned } = harness();
  const [first, second] = await Promise.all([task.start(), task.start()]);
  await settle();
  expect([first, second]).toEqual([true, true]);
  expect(spawned).toHaveLength(1);
});

test("a project with nothing to start stays stopped and says so", async () => {
  const { task, statuses } = harness(async () => undefined);
  expect(await task.start()).toBe(false);
  expect(task.status()).toBe("stopped");
  expect(statuses.at(-1)).toBe("stopped");
});

test("stop during the command lookup starts nothing", async () => {
  const lookup = Promise.withResolvers<string | undefined>();
  const { task, spawned } = harness(() => lookup.promise);
  const started = task.start();
  task.stop();
  lookup.resolve("bun dev");
  await started;
  await settle();
  expect(spawned).toHaveLength(0);
  expect(task.status()).toBe("stopped");
});

test("stop ends the process, and a process that ends by itself stops the task", async () => {
  const { task, spawned } = harness();
  await task.start();
  await settle();
  task.stop();
  await settle();
  expect(spawned[0]!.stops).toBe(1);
  expect(task.status()).toBe("stopped");

  await task.start();
  await settle();
  spawned[1]!.end();
  await settle();
  expect(task.status()).toBe("stopped");
});

test("a spawn that fails is reported and leaves the task stopped", async () => {
  const errors: unknown[] = [];
  const task = createDevTask<string>({
    ports: { current: () => [], subscribe: () => () => {} },
    command: async () => "bun dev",
    spawn: async () => {
      throw new Error("no shell");
    },
    onError: (error) => errors.push(error),
  });
  await task.start();
  await settle();
  expect(task.status()).toBe("stopped");
  expect(errors).toHaveLength(1);
});

test("startAndWait resolves once ready, and false when stopped first", async () => {
  const { task, spawned } = harness();
  const waited = task.startAndWait(new AbortController().signal, false);
  await settle();
  spawned[0]!.becomeReady();
  expect(await waited).toBe(true);

  task.stop();
  await settle();
  const second = task.startAndWait(new AbortController().signal, false);
  await settle();
  task.stop();
  expect(await second).toBe(false);
});

test("dispose waits until the process ended", async () => {
  const { task, spawned } = harness();
  await task.start();
  await settle();
  await task.dispose();
  expect(spawned[0]!.stops).toBe(1);
  expect(task.status()).toBe("stopped");
});
