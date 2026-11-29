import type { BunNetworkOptions } from "bun-wasm";

const TASK_ID_ENV = "SPROCKT_DEV_TASK_ID";

export interface ProcessStartWatch {
  command(script: string): string;
  dispose(): void;
}

export interface DevProcessStarts {
  watch(accepted: () => void): ProcessStartWatch;
  started: NonNullable<BunNetworkOptions["started"]>;
}

/** Matches Bun's launch receipt to the command submitted by this dev task. */
export function createDevProcessStarts(): DevProcessStarts {
  const pending = new Map<string, () => void>();
  return {
    watch(accepted) {
      const id = crypto.randomUUID();
      pending.set(id, accepted);
      return {
        command: (script) => `export ${TASK_ID_ENV}=${id} && ${script}`,
        dispose: () => void pending.delete(id),
      };
    },
    started(_helper, process) {
      const id = process.env[TASK_ID_ENV];
      if (id === undefined) return;
      const accepted = pending.get(id);
      pending.delete(id);
      accepted?.();
    },
  };
}
