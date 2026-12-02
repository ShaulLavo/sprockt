// Lightweight IndexedDB/OPFS storage inspection and deletion for the landing page.
// Imports only `waffle/workspaces` so `waffle/runtime.ts` stays unloaded on "/".
import { deleteWorkspace, openIdleWorkspace } from "@waffle-os/runtime/workspaces";
import { browserIdentityStore } from "../preview/identity-store";

const INDEXEDDB_MAINTENANCE_PREFIX = "bun-wasm:filesystem:indexeddb-maintenance:";
const INDEXEDDB_WRITER_PREFIX = "bun-wasm:filesystem:indexeddb:";

export async function hasOpenIndexedDbWorkspace(name: string): Promise<boolean> {
  const held = (await globalThis.navigator?.locks?.query())?.held ?? [];
  const maintenance = INDEXEDDB_MAINTENANCE_PREFIX + name;
  const writer = INDEXEDDB_WRITER_PREFIX + name;
  // Waffle takes the writer lock after opening the database, under shared maintenance.
  // Discovery and Delete hold exclusive maintenance even for names with no database.
  return (
    held.some((lock) => lock.name === maintenance && lock.mode === "shared") &&
    held.some((lock) => lock.name === writer && lock.mode === "exclusive")
  );
}

export type WorkspaceInspectionResult =
  | { readonly status: "busy" }
  | { readonly status: "missing" }
  | { readonly status: "idle"; readonly rawMeta: Uint8Array | undefined };

export async function inspectIdleWorkspaceMeta(
  name: string,
  metaPath: string,
): Promise<WorkspaceInspectionResult> {
  const idle = await openIdleWorkspace({ mode: "fast", name });
  if (idle === "busy") return { status: "busy" };
  if (typeof idle !== "object" || idle.status !== "open") return { status: "missing" };
  try {
    const rawMeta = await idle.readFile(metaPath);
    return { status: "idle", rawMeta };
  } finally {
    await idle.close().catch(() => undefined);
  }
}

/**
 * Deletes a workspace's storage, and with it the IDE's record of the workspace's preview
 * identity, in one step under Waffle's exclusive storage claims. Rejects, with the storage
 * still there, when the identity could not be forgotten.
 */
const FOREGROUND_DELETE_TIMEOUT_MS = 30_000;

export async function deleteIdleWorkspaceStorage(name: string): Promise<"deleted" | "missing" | "busy"> {
  if (!globalThis.indexedDB || !globalThis.navigator?.locks) return "missing";
  const result = await deleteWorkspace(
    { mode: "fast", name },
    {
      scope: "indexeddb",
      openTimeoutMs: FOREGROUND_DELETE_TIMEOUT_MS,
      beforeDelete: () => browserIdentityStore().forget(name),
    },
  );
  if (typeof result === "object") return result.settled;
  return result;
}
