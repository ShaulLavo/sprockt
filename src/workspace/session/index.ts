// One open workspace in this tab: the runtime and the services every pane shares. Panes take
// what they need from here through WorkspaceContext; they never reach into each other.
import { createContext, useContext } from "react";
import { createFileService, type FileService } from "../../files/service";
import type { RootedFilesystem } from "@waffle-os/runtime";
import { readOrUndefined, statOrUndefined } from "../../lib/fs/rooted";
import { readStoredMeta, writeMetaIf } from "../metadata";
import { createPreviewTransport } from "../../preview";
import type { PreviewTransport } from "../../preview/transport";
import { bootWorkspace, type BootOptions, type BootStage, type WorkspaceRuntime } from "../../runtime/boot";
import { createTerminalStore, type TerminalStore } from "../../terminal/store";
import { createDevServer, type DevServer } from "../../tasks/dev-server";
import { createDevProcessReadiness } from "../../tasks/process-readiness";
import { createCommands, createStatusItems, type Commands, type StatusItems } from "./slots";
import { hydrateWorkspaceName, type HydrateWorkspaceNameDeps } from "../hint";
import { tearDownAll } from "../lifecycle";
import { PROJECT_ROOT } from "../paths";
import { withServerEnv } from "./shell-env";
import { runFirstOpenPlan, type FirstOpenOutcome } from "./first-open";

const metaDecoder = new TextDecoder();

async function readBootPackageJson(volume: RootedFilesystem): Promise<string | undefined> {
  const path = `${PROJECT_ROOT.slice(1)}/package.json`;
  const entry = await statOrUndefined(volume, path);
  if (entry?.kind !== "file") return undefined;
  const stored = await readOrUndefined(volume, path);
  return stored ? metaDecoder.decode(stored.bytes) : undefined;
}

/** The metadata half of name hydration and adoption, over the workspace volume's root. */
function metaDeps(
  volume: RootedFilesystem,
  mayWrite: () => boolean,
): Pick<HydrateWorkspaceNameDeps, "readMeta" | "writeMeta"> {
  return {
    async readMeta() {
      const stored = await readStoredMeta(volume);
      return { raw: stored.raw, version: stored.version };
    },
    async writeMeta(json, version) {
      if (!mayWrite()) return false;
      return writeMetaIf(volume, json, version);
    },
  };
}

/** Connects workspace name hydration/adoption to a live session's root metadata and `package.json`. */
export function workspaceNameDeps(
  volume: RootedFilesystem,
  files: Pick<FileService, "read" | "writable">,
  signal?: AbortSignal,
): HydrateWorkspaceNameDeps {
  return {
    ...metaDeps(volume, () => !signal?.aborted && files.writable.getSnapshot()),
    readPackageJson: () => files.read("package.json"),
    signal,
  };
}

function bootWorkspaceNameDeps(
  volume: RootedFilesystem,
  signal: AbortSignal,
  isMoved: () => boolean,
): HydrateWorkspaceNameDeps {
  return {
    ...metaDeps(volume, () => !signal.aborted && !isMoved()),
    readPackageJson: () => readBootPackageJson(volume),
    signal,
  };
}

async function runFirstInstall(terminals: TerminalStore, signal: AbortSignal): Promise<FirstOpenOutcome> {
  terminals.requestReveal();
  const tabId = terminals.create({ title: "dev", named: true });
  const waited = await terminals.waitForProcess(tabId, signal);
  if (!waited.ok || signal.aborted || terminals.process(tabId) !== waited.process) return "retry";
  const exit = await waited.process.submit("bun install");
  return exit === 0 ? "accepted" : "retry";
}

export interface WorkspaceSession extends WorkspaceRuntime {
  readonly files: FileService;
  readonly preview: PreviewTransport;
  readonly terminals: TerminalStore;
  readonly devServer: DevServer;
  /** Status bar items other slices fill (`STATUS_SLOT` in slots.ts). */
  readonly status: StatusItems;
  /** Commands the title bar offers a button for, once registered (`COMMAND`). */
  readonly commands: Commands;
  /** Aborted when this session is revoked or disposed, cancelling background workspace tasks. */
  readonly signal: AbortSignal;
}

const movedError = () => new Error("This workspace is open in another tab, so this tab can no longer save.");

export interface OpenWorkspaceOptions extends BootOptions {
  /** Hydrate the display name from workspace metadata/package.json once storage opens (default true). */
  readonly hydrateName?: boolean;
}

export async function openWorkspace(
  id: string,
  onStage?: (stage: BootStage) => void,
  options?: OpenWorkspaceOptions,
): Promise<WorkspaceSession> {
  let moved = false;
  const lifecycle = new AbortController();
  let revoke = (): void => {
    moved = true;
    lifecycle.abort();
  };
  const forwardBootAbort = () => lifecycle.abort();
  if (options?.signal?.aborted) lifecycle.abort();
  else options?.signal?.addEventListener("abort", forwardBootAbort, { once: true });

  // The transport exists before the runtime it serves. Its preview identity is the Waffle
  // workspace id, which a recreated workspace never shares with the one it replaces.
  const preview = createPreviewTransport(id);
  const readiness = createDevProcessReadiness();
  let booted: WorkspaceRuntime;
  try {
    booted = await bootWorkspace(
      id,
      (stage) => {
        // Another tab took the workspace: this tab's storage is gone, so its writes stop here.
        if (stage === "moved") revoke();
        onStage?.(stage);
      },
      {
        ...options,
        // The transport learns about every port a Bun process listens on.
        network: {
          started: readiness.started,
          listening: (port, backend) => {
            preview.register(port, backend);
            readiness.listening(backend);
          },
          stopped: (port, backend) => preview.unregister(port, backend),
        },
        // Start hydrating as soon as workspace storage opens so the boot card shows the real
        // project name during program setup, without ever making boot wait for the naming lock.
        onStorageReady: (volume) => {
          if (options?.hydrateName === false || moved || lifecycle.signal.aborted) return;
          void hydrateWorkspaceName(
            id,
            bootWorkspaceNameDeps(volume, lifecycle.signal, () => moved),
          ).catch(() => undefined);
        },
      },
    );
  } catch (error: unknown) {
    lifecycle.abort();
    await preview.dispose();
    throw error;
  } finally {
    options?.signal?.removeEventListener("abort", forwardBootAbort);
  }
  const files = createFileService(booted.runtime);
  const shell = withServerEnv(booted.shell, preview.serverEnv);
  const terminals = createTerminalStore({ runtime: booted.runtime, shell });
  const devServer = createDevServer({
    runtime: booted.runtime,
    shell,
    files,
    preview,
    terminals,
    readiness,
  });
  const { signal } = lifecycle;
  if (!moved) terminals.create();
  const firstOpen = runFirstOpenPlan({ filesystem: booted.volume, signal }, async (plan) => {
    if (plan.dev)
      return (await devServer.startAndWait(signal, plan.install !== undefined)) ? "accepted" : "retry";
    if (!plan.install) return "retry";
    return runFirstInstall(terminals, signal);
  }).catch((error: unknown) => {
    if (!signal.aborted) console.error("Workspace startup failed", error);
  });
  let disposal: Promise<void> | undefined;
  const dispose = () => {
    lifecycle.abort();
    return (disposal ??= tearDownAll([
      () => devServer.dispose(),
      () => terminals.shutdown(),
      () => firstOpen,
      () => files.dispose(),
      () => preview.dispose(),
      () => booted.dispose(),
    ]));
  };
  // Revoking saves first leaves the editor's unsaved text for the new owner; then this tab's
  // shells stop and its runtime goes, so nothing here keeps running against storage it lost.
  revoke = () => {
    moved = true;
    files.revoke(movedError());
    void dispose().catch((error: unknown) =>
      console.error("Releasing a workspace taken by another tab failed", error),
    );
  };
  if (moved) revoke();
  return {
    ...booted,
    shell,
    files,
    preview,
    terminals,
    devServer,
    status: createStatusItems(),
    commands: createCommands(),
    signal,
    dispose,
  };
}

export const WorkspaceContext = createContext<WorkspaceSession | undefined>(undefined);

export function useWorkspace(): WorkspaceSession {
  const session = useContext(WorkspaceContext);
  if (!session) throw new Error("useWorkspace needs a WorkspaceContext provider above it");
  return session;
}
