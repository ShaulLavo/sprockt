// Boots one workspace: a Waffle runtime with the workspace's catalog volume mounted at `/`, with
// Bun, the everyday command-line programs and the shell registered on it. Nothing here knows
// about UI.
import { installShellCommands } from "bash-web";
import { installBunAdapters, installBunSharedObjects, type BunNetworkOptions } from "bun-wasm";
import { createRuntime, type MountSpec, type RootedFilesystem, type Runtime } from "@waffle-os/runtime";
import type { GuestLauncher } from "@waffle-os/runtime/programs";
import { workspaces } from "@waffle-os/runtime/workspaces";
import { installBase } from "waffle-base";
import { createGitPackage } from "waffle-git/program";
import { Errno, hasErrno, mkdirp } from "../lib/fs/rooted";
import { PROJECT_ROOT } from "../workspace/paths";
import { runtimeAssets } from "./assets";
import { bootUntilHandedOver } from "./handover";
import { rewriteGitHubReleaseTarballUrl } from "./release-fetch";

/**
 * `waiting`: another tab holds this workspace's storage, and this tab waits for it.
 * `moved`: another tab took this workspace over, so this tab's files are no longer live.
 */
export type BootStage = "storage" | "waiting" | "programs" | "ready" | "moved";

export interface BootOptions {
  /** Take the workspace away from the tab that has it. Only after the person said so. */
  readonly takeOver?: boolean;
  /** Aborts when the workspace is closed, also while it still waits for storage. */
  readonly signal?: AbortSignal;
  /** Observes Bun process launches and listening ports. */
  readonly network?: Pick<BunNetworkOptions, "started" | "listening" | "stopped">;
  /** Called as soon as workspace storage is open, before program installation starts. */
  readonly onStorageReady?: (volume: RootedFilesystem) => void;
}

/** The route names a workspace the catalog does not have (never created, or deleted). */
export class WorkspaceNotFoundError extends Error {
  constructor(readonly id: string) {
    super("This workspace does not exist. It may have been deleted.");
    this.name = "WorkspaceNotFoundError";
  }
}

/** Another tab has the workspace and did not let go of it when asked to. */
export class TakeoverRefusedError extends Error {
  constructor(reason: string) {
    super(`The other tab did not hand this workspace over (${reason}).`);
    this.name = "TakeoverRefusedError";
  }
}

/**
 * How much shared memory Bun's process groups may use: 2 GiB per group, 1 GiB per member, 8 MiB
 * stacks. The same values as bun-wasm's `BUN_MEMORY_GROUP_POLICY`, which its package does not
 * export. iPhone needs a smaller, engine-specific policy (bun-wasm `host-memory-policy.ts`).
 */
const MEMORY_GROUPS = { maximumPages: 32768, memberPages: 16384, stackBytes: 8 << 20 } as const;

/** What every shell on this runtime starts with. */
export interface ShellSettings {
  readonly wasmUrl: URL;
  readonly workerUrl: URL;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface WorkspaceRuntime {
  readonly id: string;
  readonly runtime: Runtime;
  /** The workspace volume's root (`/`), where its metadata lives outside the project. */
  readonly volume: RootedFilesystem;
  readonly shell: ShellSettings;
  /** Stops every process and releases the filesystem. Safe to call more than once. */
  dispose(): Promise<void>;
}

/** Waffle's generic launcher for WASI programs, bound to our bundled program worker. */
export function programLauncher(workerUrl: URL): GuestLauncher {
  return (context, service) =>
    service.launchWorker(context, {
      worker: workerUrl.href,
      request: {
        module: context.module,
        args: context.request.argv,
        env: context.request.env,
        interruptible: context.interruptible,
      },
    });
}

/**
 * The workspace's catalog volume at `/`, and the volatile mounts every runtime has. Guests see
 * only this workspace's volume: no other workspace's disk is mounted.
 */
function workspaceMounts(id: string): readonly MountSpec[] {
  return [
    { at: "/", type: "diskfs", workspace: id },
    { at: "/tmp", type: "tmpfs", rootMode: 0o1777, createMountPoint: true },
    { at: "/run", type: "tmpfs", rootMode: 0o755, createMountPoint: true, allowSharedMapping: true },
    { at: "/proc", type: "procfs", createMountPoint: true },
    { at: "/dev", type: "devfs", createMountPoint: true },
  ];
}

/**
 * An ordinary open never takes storage from another tab: it waits in line until that tab lets
 * go (or the workspace is closed), and the workbench asks the person meanwhile.
 */
function createWorkspaceRuntime(
  id: string,
  signal: AbortSignal | undefined,
  onStage: (stage: BootStage) => void,
): Runtime {
  return createRuntime({
    mounts: workspaceMounts(id),
    workspaceOwnership: { onBusy: "wait", ...(signal ? { signal } : {}) },
    filesystem: {
      onStateChange: (state) => {
        if (state.status === "waiting") onStage("waiting");
      },
    },
    workers: {
      preview1: runtimeAssets.programWorker,
    },
    memoryGroups: MEMORY_GROUPS,
  });
}

/** Refuses a route to a workspace the catalog does not have, before anything is mounted. */
async function requireCatalogued(id: string): Promise<void> {
  try {
    await workspaces.inspect(id);
  } catch (error) {
    if (hasErrno(error, Errno.ENOENT)) throw new WorkspaceNotFoundError(id);
    throw error;
  }
}

/** Asks the tab that has the workspace to commit and let go of it. Only after the person said so. */
async function takeOverWorkspace(id: string, signal: AbortSignal | undefined): Promise<void> {
  const result = await workspaces.requestTakeover(id, signal ? { signal } : {});
  if (result.status === "busy") throw new TakeoverRefusedError(result.reason);
}

async function installPrograms(runtime: Runtime, network: BootOptions["network"]): Promise<string> {
  installBunSharedObjects(runtime);
  const bun = installBunAdapters(runtime, {
    workerUrl: runtimeAssets.bunWorker,
    notificationWorkerUrl: runtimeAssets.bunNotificationWorker,
    engine: "browser",
    asset: runtimeAssets.bunGuest,
    network: { ...network, rewritePackageUrl: rewriteGitHubReleaseTarballUrl },
  });
  const base = installBase(runtime, { launcher: programLauncher(runtimeAssets.programWorker) });
  const shell = installShellCommands(runtime, {
    wasmUrl: runtimeAssets.shellGuest,
    workerUrl: runtimeAssets.shellWorker,
  });
  // These installers own different executable paths. Wait for all of them before teardown
  // on failure so a pending registration cannot race disposal.
  const [installedBase, installedBun, installedShell] = await Promise.allSettled([base, bun, shell]);
  if (installedBase.status === "rejected") throw installedBase.reason;
  if (installedBun.status === "rejected") throw installedBun.reason;
  if (installedShell.status === "rejected") throw installedShell.reason;
  await runtime.programs.onDemand(createGitPackage({ interpreter: "/bin/bun" }));
  return ["/bin"].concat(installedBase.value.path).join(":");
}

/**
 * On iPhone, Bun's browser engine uses native shared memory as bun-wasm's own host does
 * (`web/src/host-memory-policy.ts`): Safari there reserves each memory's full maximum up front.
 */
function phoneEnv(): Record<string, string> {
  return /\biPhone\b/.test(navigator.userAgent) ? { BUN_WASM_IPHONE_NATIVE_MEMORY: "1" } : {};
}

/**
 * Whether another tab has this workspace open right now. Opening it here would take it away
 * from that tab, so the workbench asks before it does.
 */
export async function workspaceIsOpenElsewhere(id: string): Promise<boolean> {
  try {
    const session = await workspaces.open(id, { writable: false, onBusy: "error" });
    await session.close();
    return false;
  } catch (error) {
    if (hasErrno(error, Errno.EBUSY)) return true;
    // Missing or unreadable: the boot itself reports it.
    return false;
  }
}

export async function bootWorkspace(
  id: string,
  onStage: (stage: BootStage) => void = () => {},
  options: BootOptions = {},
): Promise<WorkspaceRuntime> {
  // Reported before the runtime exists: the runtime may report `waiting` as soon as it is
  // created, and that must not be overwritten.
  onStage("storage");
  await requireCatalogued(id);
  if (options.takeOver === true) await takeOverWorkspace(id, options.signal);
  options.signal?.throwIfAborted();
  const runtime = createWorkspaceRuntime(id, options.signal, onStage);
  let disposal: Promise<void> | undefined;
  const dispose = () => (disposal ??= runtime.dispose());
  // A close while booting disposes at once; after boot, the session owns disposal.
  const { volume, path } = await bootUntilHandedOver(options.signal, dispose, async () => {
    runtime.filesystem.onOwnershipLost = () => onStage("moved");
    const root = await runtime.filesystem.root("/");
    await mkdirp(root, PROJECT_ROOT.slice(1));
    options.onStorageReady?.(root);
    onStage("programs");
    const programs = await installPrograms(runtime, options.network);
    await root.sync();
    return { volume: root, path: programs };
  });
  try {
    onStage("ready");
  } catch (error) {
    // Nobody receives the runtime when the report fails, so nobody else would dispose it.
    await dispose().catch(() => {});
    throw error;
  }
  return {
    id,
    runtime,
    volume,
    shell: {
      wasmUrl: runtimeAssets.shellGuest,
      workerUrl: runtimeAssets.shellWorker,
      cwd: PROJECT_ROOT,
      env: { PATH: path, HOME: "/home/guest", TERM: "xterm-256color", LANG: "C.UTF-8", ...phoneEnv() },
    },
    dispose,
  };
}
