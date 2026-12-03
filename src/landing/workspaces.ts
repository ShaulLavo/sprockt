// Lightweight workspace discovery, rename, retry, and deletion for the landing page, over
// Waffle's workspace catalog (catalog.ts). Only `waffle/workspaces` is loaded, lazily, so
// waffle/runtime.ts stays unloaded.
import { parseMeta, type WorkspaceMeta, type WorkspaceSource } from "../workspace/metadata";
import {
  hasWorkspaceHints,
  mergeStoredWorkspaceMeta,
  readWorkspaceHint,
  removeWorkspaceHint,
  saveWorkspaceHint,
  touchWorkspaceHint,
} from "../workspace/hint";
import type { TemplateId } from "../templates/metadata";

export { hasWorkspaceHints, touchWorkspaceHint };

// Serialize same-tab storage probes and mutations so a focus/visibility refresh never collides
// with an explicit rename, retry, or delete on the same workspace lease.
let storageQueue: Promise<unknown> = Promise.resolve();
let discoverySeq = 0;
let handoffSkipId: string | undefined;
let handoffSkipThroughSeq = 0;

function runSerialized<T>(task: () => Promise<T>): Promise<T> {
  const result = storageQueue.then(task, task);
  storageQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export interface StoredWorkspaceSummary {
  readonly id: string;
  readonly name: string;
  readonly template: string;
  readonly created?: string;
  readonly lastOpened?: string;
  readonly state?: WorkspaceMeta["state"];
  readonly source?: WorkspaceSource;
  readonly meta?: WorkspaceMeta;
  readonly openInOtherTab: boolean;
}

function summaryFromMeta(
  id: string,
  meta: WorkspaceMeta | undefined,
  openInOtherTab: boolean,
): StoredWorkspaceSummary {
  return {
    id,
    name: meta?.name ?? id,
    template: meta?.template ?? "blank",
    created: meta?.created,
    lastOpened: meta?.lastOpened,
    state: meta?.state,
    source: meta?.source,
    meta,
    openInOtherTab,
  };
}

function unverifiedWorkspace(id: string, openInOtherTab: boolean): StoredWorkspaceSummary {
  return summaryFromMeta(id, readWorkspaceHint(id), openInOtherTab);
}

function compareWorkspaces(a: StoredWorkspaceSummary, b: StoredWorkspaceSummary): number {
  if (a.openInOtherTab !== b.openInOtherTab) return a.openInOtherTab ? -1 : 1;
  const aTime = a.lastOpened ? Date.parse(a.lastOpened) : 0;
  const bTime = b.lastOpened ? Date.parse(b.lastOpened) : 0;
  if (aTime !== bTime) return bTime - aTime;
  return a.id.localeCompare(b.id);
}

export function listStoredWorkspaces(): Promise<StoredWorkspaceSummary[]> {
  const mySeq = ++discoverySeq;
  return runSerialized(async () => {
    const { catalogIds, probeWorkspace } = await import("./catalog");
    const ids = await catalogIds();
    if (ids.length === 0) return [];
    const skipId = mySeq <= handoffSkipThroughSeq ? handoffSkipId : undefined;

    const results = await Promise.all(
      ids.map(async (id): Promise<StoredWorkspaceSummary | undefined> => {
        if (id === skipId) return unverifiedWorkspace(id, false);
        try {
          const outcome = await probeWorkspace(id);
          if (outcome.status === "missing") return undefined;
          if (outcome.status === "unreadable") return unverifiedWorkspace(id, false);
          if (outcome.status === "busy") return unverifiedWorkspace(id, true);
          // Re-read the hint after async disk inspection so a name adopted in another tab during
          // the probe is never overwritten by a stale pre-probe snapshot.
          const hint = readWorkspaceHint(id);
          const meta = parseMeta(outcome.rawMeta);
          if (!meta) return summaryFromMeta(id, hint, false);
          const merged = mergeStoredWorkspaceMeta(id, meta, hint);
          saveWorkspaceHint(id, merged);
          return summaryFromMeta(id, merged, false);
        } catch {
          return unverifiedWorkspace(id, false);
        }
      }),
    );

    const summaries = results.filter((entry): entry is StoredWorkspaceSummary => entry !== undefined);
    summaries.sort(compareWorkspaces);
    return summaries;
  });
}

export function deleteStoredWorkspace(id: string): Promise<"deleted" | "missing" | "busy"> {
  return runSerialized(async () => {
    const { removeWorkspace } = await import("./catalog");
    const result = await removeWorkspace(id);
    if (result !== "busy") removeWorkspaceHint(id);
    return result;
  });
}

export function renameStoredWorkspace(
  id: string,
  nextName: string,
): Promise<
  | { readonly status: "renamed"; readonly meta: WorkspaceMeta }
  | { readonly status: "busy" | "missing" | "invalid" }
> {
  return runSerialized(async () => {
    const { renameWorkspace } = await import("../templates/seed");
    const result = await renameWorkspace(id, nextName);
    if (result.status === "renamed") saveWorkspaceHint(id, result.meta);
    if (result.status === "missing") removeWorkspaceHint(id);
    return result;
  });
}

export function retryStoredWorkspace(
  id: string,
  templateId: string,
  name?: string,
): Promise<
  | { readonly status: "seeded"; readonly meta: WorkspaceMeta }
  | { readonly status: "already-ready" | "busy" | "missing" }
> {
  return runSerialized(async () => {
    const { retrySeedWorkspace } = await import("../templates/seed");
    const result = await retrySeedWorkspace(id, templateId, name);
    if (result.status === "seeded") saveWorkspaceHint(id, result.meta);
    if (result.status === "missing") removeWorkspaceHint(id);
    if (result.status === "seeded" || result.status === "already-ready") {
      handoffSkipId = id;
      handoffSkipThroughSeq = discoverySeq;
    }
    return result;
  });
}

export function seedStoredWorkspace(
  templateId: TemplateId,
): Promise<{ readonly id: string; readonly meta: WorkspaceMeta }> {
  return runSerialized(async () => {
    const { seedWorkspace } = await import("../templates/seed");
    const result = await seedWorkspace(templateId);
    saveWorkspaceHint(result.id, result.meta);
    handoffSkipId = result.id;
    handoffSkipThroughSeq = discoverySeq;
    return result;
  });
}
