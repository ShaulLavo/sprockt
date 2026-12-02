// The browser storage dependencies of `createWorkspaceWithFiles` and the hand-off to the
// workbench once a workspace is written. Uses Waffle's public `openIdleWorkspace({ writable: true })`
// under an exclusive non-stealing lock, so creation never attaches to another tab's workspace and
// `waffle/runtime.ts` stays unloaded.
import { openIdleWorkspace, type WritableIdleWorkspace } from "@waffle-os/runtime/workspaces";
import { notifyWorkspaceWriterSettled } from "../workspace/hint";
import { isWorkspaceId, PROJECT_ROOT, projectPath, storageName } from "../workspace/paths";
import { replaceRoute } from "./navigation";
import type { NewWorkspaceDeps, WorkspaceWriter } from "./new-workspace";

export interface BrowserWriterOptions {
  /**
   * Whether closing this writer notifies same-tab landing subscribers. Background imports/restores
   * default to `true`; foreground landing actions (starter launch, retry, rename) pass `false` so
   * closing their own writer never triggers a competing discovery probe before handoff.
   */
  readonly notifyOnClose?: boolean;
}

function parentDirectory(path: string): string | undefined {
  const slash = path.lastIndexOf("/");
  return slash > 0 ? path.slice(0, slash) : undefined;
}

async function closeIdle(idle: WritableIdleWorkspace, notifyOnClose: boolean): Promise<void> {
  try {
    await idle.close();
  } finally {
    if (notifyOnClose) notifyWorkspaceWriterSettled();
  }
}

function createIdleWriter(idle: WritableIdleWorkspace, notifyOnClose: boolean): WorkspaceWriter {
  return {
    files: {
      async writeMany(files) {
        const mapped: Record<string, string | Uint8Array> = {};
        for (const [relativePath, content] of Object.entries(files)) {
          mapped[projectPath(relativePath)] = content;
        }
        await idle.mkdirp(PROJECT_ROOT);
        await idle.writeFiles(mapped);
      },
    },
    runtime: {
      filesystem: {
        mkdirp: (path: string) => idle.mkdirp(path),
        readFile: (path: string) => idle.readFile(path),
        async writeFile(path: string, content: string | Uint8Array): Promise<void> {
          const parent = parentDirectory(path);
          if (parent) await idle.mkdirp(parent);
          await idle.writeFile(path, content);
        },
        remove: (path: string) => idle.remove(path),
        flush: () => idle.flush(),
      },
    },
    dispose(): Promise<void> {
      return closeIdle(idle, notifyOnClose);
    },
  };
}

// Give foreground workspace creation and retry opens generous headroom over Waffle's 5s default
// so heavy browser IndexedDB contention never reports a fresh workspace id as "busy"/"taken".
const FOREGROUND_OPEN_TIMEOUT_MS = 30_000;

/**
 * Atomically creates and claims a brand-new workspace under an exclusive non-stealing lock.
 * Returns `"taken"` if any workspace already exists or is held by another tab.
 */
export async function createNewBrowserWriter(
  id: string,
  signal?: AbortSignal,
  options: BrowserWriterOptions = {},
): Promise<WorkspaceWriter | "taken"> {
  signal?.throwIfAborted();
  const notifyOnClose = options.notifyOnClose ?? true;
  // Omit `signal` from the handle so cancelling after database creation still lets
  // `createWorkspaceWithFiles` persist the incomplete marker before closing.
  const opened = await openIdleWorkspace(
    { mode: "fast", name: storageName(id) },
    { writable: true, create: "new", scope: "indexeddb", openTimeoutMs: FOREGROUND_OPEN_TIMEOUT_MS },
  );
  if (typeof opened !== "object" || opened.status !== "open") return "taken";
  return createIdleWriter(opened, notifyOnClose);
}

/**
 * Opens an existing workspace under a single non-stealing exclusive lock without creating a
 * missing database. Returns `"busy"` if another tab holds it, or `"missing"` if absent/unreadable.
 */
export async function openExistingBrowserWriter(
  id: string,
  signal?: AbortSignal,
  options: BrowserWriterOptions = {},
): Promise<WorkspaceWriter | "busy" | "missing"> {
  signal?.throwIfAborted();
  const notifyOnClose = options.notifyOnClose ?? true;
  const opened = await openIdleWorkspace(
    { mode: "fast", name: storageName(id) },
    { writable: true, create: false, scope: "indexeddb", openTimeoutMs: FOREGROUND_OPEN_TIMEOUT_MS },
  );
  if (opened === "busy") return "busy";
  if (typeof opened !== "object" || opened.status !== "open") return "missing";
  return createIdleWriter(opened, notifyOnClose);
}

export function createBrowserWorkspaceDeps(options: BrowserWriterOptions = {}): NewWorkspaceDeps {
  return {
    createNew: (id, signal) => createNewBrowserWriter(id, signal, options),
    openExisting: (id, signal) => openExistingBrowserWriter(id, signal, options),
  };
}

export const browserWorkspaceDeps: NewWorkspaceDeps = createBrowserWorkspaceDeps();

/** Browser deps for foreground landing actions that own their own navigation or explicit refresh. */
export const quietBrowserWorkspaceDeps: NewWorkspaceDeps = createBrowserWorkspaceDeps({
  notifyOnClose: false,
});

/**
 * Opens the finished workspace, unless the visitor left while it was being written. The
 * workspace is complete either way and stays; it is listed on the landing page.
 */
export function openUnlessCancelled(id: string, signal: AbortSignal): void {
  if (!signal.aborted) replaceRoute({ kind: "workspace", id });
}

/** `?into=<id>` on an import URL: Retry of an unfinished import rewrites that workspace. */
export function retryTarget(search: string): string | undefined {
  const into = new URLSearchParams(search).get("into");
  return into && isWorkspaceId(into) ? into : undefined;
}
