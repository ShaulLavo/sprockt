// Finding and acting on workspaces whose writing was cut off (marker `state: "importing"` in
// .sprockt/workspace.json, see new-workspace.ts). Shared with the landing page and with
// template seeding: anything that writes a new workspace through `createWorkspaceWithFiles`
// gets the marker, and the landing list shows the result through `IncompleteRow`.
import { routePath } from "../routing/routes";
import { INCOMPLETE, parseMeta, type WorkspaceMeta } from "../workspace/metadata";

/** What `readIncomplete` needs: the stored metadata file, read without taking the workspace. */
export type ReadStoredMeta = (
  id: string,
) => Promise<
  { readonly status: "idle"; readonly rawMeta: Uint8Array | undefined } | { readonly status: string }
>;

/**
 * The metadata of workspace `id` when its marker is still set, else `undefined`. Reads the
 * stored workspace without booting it; a workspace open in another tab reads as not incomplete.
 */
export async function readIncomplete(id: string, read: ReadStoredMeta): Promise<WorkspaceMeta | undefined> {
  const outcome = await read(id);
  if (outcome.status !== "idle" || !("rawMeta" in outcome)) return undefined;
  const meta = parseMeta(outcome.rawMeta);
  return meta?.state === INCOMPLETE ? meta : undefined;
}

/**
 * Where Retry goes: the import of the recorded source, rewriting this same workspace. Share
 * links do not record their fragment, so an unfinished share can only be deleted.
 */
export function retryPath(id: string, meta: WorkspaceMeta): string | undefined {
  const source = meta.source;
  if (source?.kind !== "github") return undefined;
  const path = routePath({
    kind: "github",
    owner: source.owner,
    repo: source.repo,
    ...(source.ref ? { branch: source.ref } : {}),
    ...(source.ref && source.subdir ? { subdir: source.subdir } : {}),
  });
  return `${path}?into=${id}`;
}
