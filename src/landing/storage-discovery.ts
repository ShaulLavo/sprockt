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
  | { readonly status: "unreadable"; readonly error?: unknown }
  | { readonly status: "idle"; readonly rawMeta: Uint8Array | undefined };

export interface StorageDiscoveryDeps {
  readonly openIdleWorkspace?: typeof openIdleWorkspace;
  readonly deleteWorkspace?: typeof deleteWorkspace;
  readonly forgetIdentity?: (name: string) => Promise<void>;
  readonly hasBrowserStorage?: () => boolean;
}

export async function inspectIdleWorkspaceMeta(
  name: string,
  metaPath: string,
  deps?: Pick<StorageDiscoveryDeps, "openIdleWorkspace">,
): Promise<WorkspaceInspectionResult> {
  const openIdle = deps?.openIdleWorkspace ?? openIdleWorkspace;
  const idle = await openIdle({ mode: "fast", name });
  if (idle === "busy") return { status: "busy" };
  if (idle === "missing") return { status: "missing" };
  if (typeof idle !== "object" || idle.status !== "open") {
    return { status: "unreadable", error: typeof idle === "object" ? idle.error : undefined };
  }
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

export async function deleteIdleWorkspaceStorage(
  name: string,
  deps?: Pick<StorageDiscoveryDeps, "deleteWorkspace" | "forgetIdentity" | "hasBrowserStorage">,
): Promise<"deleted" | "missing" | "busy"> {
  const available = deps?.hasBrowserStorage
    ? deps.hasBrowserStorage()
    : Boolean(globalThis.indexedDB && globalThis.navigator?.locks);
  if (!available) return "missing";
  const remove = deps?.deleteWorkspace ?? deleteWorkspace;
  const forget = deps?.forgetIdentity ?? ((target: string) => browserIdentityStore().forget(target));
  const result = await remove(
    { mode: "fast", name },
    {
      scope: "indexeddb",
      openTimeoutMs: FOREGROUND_DELETE_TIMEOUT_MS,
      beforeDelete: () => forget(name),
    },
  );
  if (typeof result === "object") return result.settled;
  return result;
}
