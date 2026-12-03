// The landing page's view of Waffle's workspace catalog: which workspaces exist, what their
// metadata says, and deleting one. Imports only `waffle/workspaces`, so `waffle/runtime.ts`
// stays unloaded on "/".
import { Errno } from "@waffle-os/runtime";
import { workspaces, type WorkspacesApi } from "@waffle-os/runtime/workspaces";
import { hasErrno } from "../lib/fs/rooted";
import { readStoredMeta } from "../workspace/metadata";
import { isWorkspaceId } from "../workspace/paths";

export type CatalogApi = Pick<WorkspacesApi, "list" | "open" | "remove">;

export type WorkspaceProbe =
  | { readonly status: "busy" }
  | { readonly status: "missing" }
  | { readonly status: "unreadable"; readonly error: unknown }
  | { readonly status: "idle"; readonly rawMeta: Uint8Array | undefined };

/**
 * The ids of every workspace in the catalog. A workspace stored before the catalog existed has
 * no row, so it is not listed; its storage is left as it is.
 */
export async function catalogIds(api: CatalogApi = workspaces): Promise<string[]> {
  const listed = await api.list();
  return listed.map((info) => info.id).filter(isWorkspaceId);
}

/** Reads a workspace's metadata file without taking the workspace from a tab that has it. */
export async function probeWorkspace(id: string, api: CatalogApi = workspaces): Promise<WorkspaceProbe> {
  let session: Awaited<ReturnType<CatalogApi["open"]>>;
  try {
    session = await api.open(id, { writable: false, onBusy: "error" });
  } catch (error) {
    if (hasErrno(error, Errno.EBUSY)) return { status: "busy" };
    if (hasErrno(error, Errno.ENOENT)) return { status: "missing" };
    return { status: "unreadable", error };
  }
  try {
    return { status: "idle", rawMeta: (await readStoredMeta(session.filesystem)).raw };
  } catch (error) {
    return { status: "unreadable", error };
  } finally {
    await session.close().catch(() => undefined);
  }
}

/**
 * Deletes a workspace. When the browser holds the storage delete back (Firefox can leave it
 * pending), Waffle answers `queued`: the workspace is already gone from the catalog and the
 * browser finishes in the background, so it counts as deleted and nothing here waits for it.
 */
export async function removeWorkspace(
  id: string,
  api: CatalogApi = workspaces,
): Promise<"deleted" | "missing" | "busy"> {
  let result: Awaited<ReturnType<CatalogApi["remove"]>>;
  try {
    result = await api.remove(id);
  } catch (error) {
    if (hasErrno(error, Errno.EBUSY)) return "busy";
    if (hasErrno(error, Errno.ENOENT)) return "missing";
    throw error;
  }
  if (result.status === "queued") {
    result.settled.catch((error: unknown) => {
      console.warn("[sprockt] queued workspace storage delete failed", id, error);
    });
  }
  return "deleted";
}
