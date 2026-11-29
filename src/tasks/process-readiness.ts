import type { BunNetworkOptions, RuntimeNetworkHelper } from "bun-wasm";

const TASK_ID_ENV = "SPROCKT_DEV_TASK_ID";

export interface DevProcessReadiness {
  watch(ready: () => void): { command(script: string): string; dispose(): void };
  started: NonNullable<BunNetworkOptions["started"]>;
  listening(helper: RuntimeNetworkHelper): void;
}

/** Matches listening sockets to the submitted dev task, including its Bun child processes. */
export function createDevProcessReadiness(): DevProcessReadiness {
  const pending = new Map<string, () => void>();
  const helpers = new WeakMap<RuntimeNetworkHelper, string>();
  return {
    watch(ready) {
      const id = crypto.randomUUID();
      pending.set(id, ready);
      return {
        command: (script) => `export ${TASK_ID_ENV}=${id} && ${script}`,
        dispose: () => void pending.delete(id),
      };
    },
    started(helper, process) {
      const id = process.env[TASK_ID_ENV];
      if (id !== undefined && pending.has(id)) helpers.set(helper, id);
    },
    listening(helper) {
      const id = helpers.get(helper);
      if (id === undefined) return;
      const ready = pending.get(id);
      pending.delete(id);
      ready?.();
    },
  };
}
