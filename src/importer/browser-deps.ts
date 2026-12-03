// The browser storage dependencies of `createWorkspaceWithFiles` and the hand-off to the
// workbench once a workspace is written. New workspaces come from Waffle's catalog
// (`workspaces.create`), and every writer holds the workspace's exclusive lease through
// `workspaces.open`, which never takes a workspace from another tab. Only `waffle/workspaces`
// is loaded, so `waffle/runtime.ts` stays unloaded.
import { Errno } from "@waffle-os/runtime";
import { workspaces, type WorkspaceSession } from "@waffle-os/runtime/workspaces";
import { hasErrno } from "../lib/fs/rooted";
import { notifyWorkspaceWriterSettled } from "../workspace/hint";
import { isWorkspaceId } from "../workspace/paths";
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

function sessionWriter(session: WorkspaceSession, notifyOnClose: boolean): WorkspaceWriter {
  return {
    root: session.filesystem,
    async dispose() {
      try {
        await session.close();
      } finally {
        if (notifyOnClose) notifyWorkspaceWriterSettled();
      }
    },
  };
}

/** Creates a workspace in the catalog and opens it exclusively for writing. */
async function createNewBrowserWriter(
  name: string,
  signal?: AbortSignal,
  options: BrowserWriterOptions = {},
): Promise<{ readonly id: string; readonly writer: WorkspaceWriter }> {
  signal?.throwIfAborted();
  const info = await workspaces.create({ name });
  // Not `signal`: cancelling after creation still lets `createWorkspaceWithFiles` persist the
  // incomplete marker before closing.
  const session = await workspaces.open(info.id, { writable: true, onBusy: "error" });
  return { id: info.id, writer: sessionWriter(session, options.notifyOnClose ?? true) };
}

/**
 * Opens an existing workspace under its exclusive lease without creating it. Returns `"busy"`
 * if another tab holds it, or `"missing"` if the catalog has no such workspace.
 */
export async function openExistingBrowserWriter(
  id: string,
  signal?: AbortSignal,
  options: BrowserWriterOptions = {},
): Promise<WorkspaceWriter | "busy" | "missing"> {
  signal?.throwIfAborted();
  try {
    const session = await workspaces.open(id, { writable: true, onBusy: "error" });
    return sessionWriter(session, options.notifyOnClose ?? true);
  } catch (error) {
    if (hasErrno(error, Errno.EBUSY)) return "busy";
    if (hasErrno(error, Errno.ENOENT)) return "missing";
    throw error;
  }
}

function createBrowserWorkspaceDeps(options: BrowserWriterOptions = {}): NewWorkspaceDeps {
  return {
    createNew: (name, signal) => createNewBrowserWriter(name, signal, options),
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
