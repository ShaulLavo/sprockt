// What this browser remembers about a workspace without opening its storage: the metadata it
// had when it was last created, renamed, hydrated or listed here. Reactive via `hintRevision`, so
// the title bar, boot screen and explorer update immediately when a workspace's real name is
// hydrated from `/.sprockt/workspace.json` or `package.json`.
import {
  deriveGitHubWorkspaceName,
  INCOMPLETE,
  parseMeta,
  serializeMeta,
  type WorkspaceMeta,
} from "./metadata";
import { createSubscribable, type Subscribable } from "@shaulavo/workbench/core";
import type { EntryVersion } from "@waffle-os/runtime";
import {
  deriveUploadFolderName,
  isPlaceholderWorkspaceName,
  mergeDerivedWorkspaceName,
  packageJsonName,
} from "./workspace-meta";

export const WORKSPACE_HINT_PREFIX = "sprockt:ws-meta:";
const WORKSPACE_PENDING_NAME_PREFIX = "sprockt:ws-pending-name:";

const hintRevision = createSubscribable(0);
/** Increments whenever any workspace hint in this browser changes. */
export const workspaceHintsRevision: Subscribable<number> = hintRevision;
const writerSettledListeners = new Set<() => void>();

/** Subscribes to notifications that a same-tab workspace writer finished closing its storage lock. */
export function onWorkspaceWriterSettled(listener: () => void): () => void {
  writerSettledListeners.add(listener);
  return () => {
    writerSettledListeners.delete(listener);
  };
}

/** Notifies same-tab views (such as the landing list) that a background workspace writer closed. */
export function notifyWorkspaceWriterSettled(): void {
  for (const listener of Array.from(writerSettledListeners)) {
    try {
      listener();
    } catch {
      // Keep notifying other subscribers.
    }
  }
}
/**
 * In-memory fallback populated only when `localStorage.setItem` throws (private mode or full
 * quota). Preferred over stale `localStorage` entries until another write succeeds or storage
 * changes externally.
 */
const fallbackHints = new Map<string, WorkspaceMeta>();
const fallbackPendingNames = new Map<string, string>();

function bumpHints(): void {
  hintRevision.set((value) => value + 1);
}

function readPendingWorkspaceName(id: string): string | undefined {
  const fallback = fallbackPendingNames.get(id);
  if (fallback) return fallback;
  try {
    const raw = localStorage.getItem(WORKSPACE_PENDING_NAME_PREFIX + id)?.trim();
    return raw || undefined;
  } catch {
    return undefined;
  }
}

function savePendingWorkspaceName(id: string, name: string): void {
  const trimmed = name.trim();
  if (!trimmed) return;
  try {
    localStorage.setItem(WORKSPACE_PENDING_NAME_PREFIX + id, trimmed);
    fallbackPendingNames.delete(id);
  } catch {
    fallbackPendingNames.set(id, trimmed);
  }
}

function clearPendingWorkspaceName(id: string): void {
  fallbackPendingNames.delete(id);
  try {
    localStorage.removeItem(WORKSPACE_PENDING_NAME_PREFIX + id);
  } catch {
    // Ignore private-mode refusals.
  }
}

/** Clears a pending name once its hint is durable in localStorage or replaced by a different name. */
function clearPendingIfReplacedOrDurable(id: string, name: string): void {
  if (!fallbackHints.has(id) || readPendingWorkspaceName(id) !== name) {
    clearPendingWorkspaceName(id);
  }
}

/** Handles cross-tab `storage` events; exported for unit testing. */
export function handleHintStorageEvent(key: string | null): void {
  if (key === null) {
    fallbackHints.clear();
    fallbackPendingNames.clear();
    bumpHints();
    return;
  }
  if (key.startsWith(WORKSPACE_PENDING_NAME_PREFIX)) {
    fallbackPendingNames.delete(key.slice(WORKSPACE_PENDING_NAME_PREFIX.length));
    return;
  }
  if (!key.startsWith(WORKSPACE_HINT_PREFIX)) return;
  fallbackHints.delete(key.slice(WORKSPACE_HINT_PREFIX.length));
  bumpHints();
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => handleHintStorageEvent(event.key));
}

/** The name to show for a workspace: the one it was given, or its id when this browser has none. */
export function workspaceName(id: string): string {
  return readWorkspaceHint(id)?.name ?? id;
}

export function readWorkspaceHint(id: string): WorkspaceMeta | undefined {
  const fallback = fallbackHints.get(id);
  if (fallback) return fallback;
  try {
    return parseMeta(localStorage.getItem(WORKSPACE_HINT_PREFIX + id) ?? undefined);
  } catch {
    return undefined;
  }
}

export function saveWorkspaceHint(id: string, meta: WorkspaceMeta): void {
  const { name, template, created, lastOpened, state, defaultName, source } = meta;
  const display = { name, template, created, lastOpened, state, defaultName, source };
  const explicitName = name && !isPlaceholderWorkspaceName(meta);
  const pending = readPendingWorkspaceName(id);
  try {
    localStorage.setItem(WORKSPACE_HINT_PREFIX + id, serializeMeta(display));
    fallbackHints.delete(id);
    if (explicitName) clearPendingWorkspaceName(id);
  } catch {
    fallbackHints.set(id, display);
    // Keep a matching pending name in localStorage until either the full hint or workspace.json
    // is stored durably; clear it immediately only when replaced by a different explicit name.
    if (explicitName && pending !== name) {
      clearPendingWorkspaceName(id);
    }
  }
  bumpHints();
}

/** Whether this browser remembers any workspace, known at once, before storage is read. */
export function hasWorkspaceHints(): boolean {
  if (fallbackHints.size > 0) return true;
  try {
    return Object.keys(localStorage).some((key) => key.startsWith(WORKSPACE_HINT_PREFIX));
  } catch {
    return false;
  }
}

export function removeWorkspaceHint(id: string): void {
  clearPendingWorkspaceName(id);
  fallbackHints.delete(id);
  try {
    localStorage.removeItem(WORKSPACE_HINT_PREFIX + id);
  } catch {
    // Ignore private-mode refusals.
  }
  bumpHints();
}

export function touchWorkspaceHint(id: string): void {
  const existing = readWorkspaceHint(id);
  if (!existing) return;
  saveWorkspaceHint(id, { ...existing, lastOpened: new Date().toISOString() });
}

export interface HydrateWorkspaceNameDeps {
  /** The metadata file and its version (undefined when there is no file). */
  readMeta(): Promise<{ readonly raw: string | Uint8Array | undefined; readonly version?: EntryVersion }>;
  /**
   * Writes the metadata only over `version` (or only where there is none yet). Resolves false
   * when someone else changed the file since it was read; nothing was written then.
   */
  writeMeta?(json: string, version: EntryVersion | undefined): Promise<boolean>;
  readPackageJson(): Promise<string | undefined>;
  readonly signal?: AbortSignal;
  now?: () => Date;
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  return new DOMException("The operation was aborted.", "AbortError");
}

function waitUnlessAborted(promise: Promise<unknown>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return promise.then(() => undefined);
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.finally(() => {
      signal.removeEventListener("abort", onAbort);
      if (!signal.aborted) resolve();
    });
  });
}

const metaQueues = new Map<string, Promise<unknown>>();

/**
 * Runs metadata read-modify-writes for one workspace one after another within this tab. Other
 * writers (the shell, another page) are handled by the conditional write itself (`writeMeta`).
 */
function withWorkspaceMetaQueue<T>(id: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  const previous = metaQueues.get(id) ?? Promise.resolve();
  const next = waitUnlessAborted(previous, signal).then(() => {
    if (signal?.aborted) throw abortError(signal);
    return task();
  });
  // Keep the queue tail chained to `previous` too so aborting a queued waiter never lets a
  // later caller overlap with the still-active holder.
  const tail = Promise.allSettled([previous, next]).then(() => undefined);
  metaQueues.set(id, tail);
  void tail.finally(() => {
    if (metaQueues.get(id) === tail) metaQueues.delete(id);
  });
  return next;
}

/**
 * Merges a landing disk read with a browser hint, preserving adopted names if disk has no
 * explicit name yet.
 */
export function mergeStoredWorkspaceMeta(
  id: string,
  diskMeta: WorkspaceMeta,
  hint: WorkspaceMeta | undefined,
): WorkspaceMeta {
  const lastOpened = newerTimestamp(diskMeta.lastOpened, hint?.lastOpened) ?? diskMeta.lastOpened;
  if (explicitWorkspaceName(diskMeta)) return { ...diskMeta, lastOpened };
  const candidate = rememberedName(id, hint) ?? readPendingWorkspaceName(id);
  if (!candidate) return { ...diskMeta, lastOpened };
  const { defaultName: _placeholder, ...rest } = diskMeta;
  return { ...rest, name: candidate, lastOpened };
}

type MetaRead =
  | {
      readonly ok: true;
      readonly disk: WorkspaceMeta | undefined;
      readonly readable: boolean;
      readonly version: EntryVersion | undefined;
    }
  | { readonly ok: false };

async function readMetaStrict(deps: HydrateWorkspaceNameDeps): Promise<MetaRead> {
  try {
    const { raw, version } = await deps.readMeta();
    const disk = parseMeta(raw);
    return { ok: true, disk, readable: raw === undefined || disk !== undefined, version };
  } catch {
    return { ok: false };
  }
}

function explicitWorkspaceName(meta: WorkspaceMeta | undefined): string | undefined {
  return meta && !isPlaceholderWorkspaceName(meta) ? meta.name : undefined;
}

function rememberedName(id: string, hint: WorkspaceMeta | undefined): string | undefined {
  const name = explicitWorkspaceName(hint);
  return name === id ? undefined : name;
}

function newerTimestamp(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b;
  if (!b) return a;
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (Number.isNaN(aMs)) return b;
  if (Number.isNaN(bMs)) return a;
  return aMs >= bMs ? a : b;
}

/** Persists `meta` over the version it was merged from; a concurrent change wins and is kept. */
async function persistDerivedMeta(
  id: string,
  deps: HydrateWorkspaceNameDeps,
  meta: WorkspaceMeta,
  version: EntryVersion | undefined,
): Promise<void> {
  if (!deps.writeMeta || meta.state === INCOMPLETE) return;
  const written = await deps.writeMeta(serializeMeta(meta), version).catch(() => false);
  if (written) clearPendingWorkspaceName(id);
}

async function deriveNameFromWorkspace(
  id: string,
  disk: WorkspaceMeta | undefined,
  deps: HydrateWorkspaceNameDeps,
): Promise<string | undefined> {
  if (disk?.source?.kind === "github") {
    return deriveGitHubWorkspaceName(disk.source.repo, disk.source.subdir);
  }
  const pending = readPendingWorkspaceName(id);
  if (pending) return pending;
  return packageJsonName(await deps.readPackageJson().catch(() => undefined));
}

function rememberOpenedWorkspace(
  id: string,
  disk: WorkspaceMeta,
  hint: WorkspaceMeta | undefined,
  nowIso: string,
): void {
  const lastOpened = newerTimestamp(newerTimestamp(disk.lastOpened, hint?.lastOpened), nowIso);
  const name = disk.name ?? hint?.name;
  const defaultName = disk.name ? disk.defaultName : hint?.defaultName;
  saveWorkspaceHint(id, { ...disk, name, defaultName, lastOpened });
}

async function commitDerivedHydration(
  id: string,
  derived: string,
  latestHint: WorkspaceMeta | undefined,
  deps: HydrateWorkspaceNameDeps,
  now: Date,
  nowIso: string,
): Promise<string> {
  // Re-read metadata before merging so a concurrent writer (e.g. an import writing `source` and
  // `pendingImport`) is never clobbered by a stale snapshot.
  const freshRead = await readMetaStrict(deps);
  if (!freshRead.ok || deps.signal?.aborted) return readWorkspaceHint(id)?.name ?? id;
  const { disk, readable, version } = freshRead;
  if (disk?.name && !isPlaceholderWorkspaceName(disk)) {
    clearPendingWorkspaceName(id);
    rememberOpenedWorkspace(id, disk, latestHint, nowIso);
    return disk.name;
  }
  const meta = mergeDerivedWorkspaceName(disk, derived, now, latestHint);
  saveWorkspaceHint(id, meta);
  if (readable) await persistDerivedMeta(id, deps, meta, version);
  return derived;
}

/**
 * Hydrates a workspace's display name from `/.sprockt/workspace.json` -> root `package.json`,
 * updating the reactive hint without ever overwriting an explicit user rename, legacy name,
 * or unreadable metadata file. Retries persisting a non-placeholder hint name if an earlier
 * metadata write failed transiently.
 */
export function hydrateWorkspaceName(id: string, deps: HydrateWorkspaceNameDeps): Promise<string> {
  return withWorkspaceMetaQueue(
    id,
    async () => {
      if (deps.signal?.aborted) return readWorkspaceHint(id)?.name ?? id;
      const now = deps.now ? deps.now() : new Date();
      const nowIso = now.toISOString();
      const metaRead = await readMetaStrict(deps);
      const hint = readWorkspaceHint(id);
      if (!metaRead.ok || deps.signal?.aborted) return hint?.name ?? id;

      const { disk, readable, version } = metaRead;
      if (disk?.name && !isPlaceholderWorkspaceName(disk)) {
        clearPendingWorkspaceName(id);
        rememberOpenedWorkspace(id, disk, hint, nowIso);
        return disk.name;
      }

      // If an earlier adoption/rename saved a real hint while disk still holds a placeholder or
      // nothing, retry persisting it to disk so clearing browser storage never loses the name.
      const hintName = rememberedName(id, hint);
      if (hintName) {
        const lastOpened = newerTimestamp(hint?.lastOpened, nowIso) ?? nowIso;
        const meta = mergeDerivedWorkspaceName(disk, hintName, new Date(lastOpened), hint);
        saveWorkspaceHint(id, meta);
        if (readable) await persistDerivedMeta(id, deps, meta, version);
        return hintName;
      }

      const derived = await deriveNameFromWorkspace(id, disk, deps);
      const latestHint = readWorkspaceHint(id);
      if (deps.signal?.aborted) return latestHint?.name ?? id;
      const latestName = rememberedName(id, latestHint);
      if (latestName) return latestName;
      if (derived) return commitDerivedHydration(id, derived, latestHint, deps, now, nowIso);

      if (disk) {
        rememberOpenedWorkspace(id, disk, latestHint, nowIso);
        return disk.name ?? latestHint?.name ?? id;
      }

      return latestHint?.name ?? id;
    },
    deps.signal,
  );
}

export interface UploadedNameItem {
  readonly path: string;
  readonly data?: Blob;
}

async function uploadedPackageJsonName(items: readonly UploadedNameItem[]): Promise<string | undefined> {
  const rootPkg = items.find((item) => item.path === "package.json" && item.data !== undefined);
  if (!rootPkg?.data) return undefined;
  const text = await rootPkg.data.text().catch(() => undefined);
  return packageJsonName(text);
}

/**
 * Adopts a project name from a root folder upload or uploaded root `package.json` when the
 * workspace still has no real name (never overwrites an explicit rename, named project, or
 * unreadable metadata file). Records a folder-name candidate synchronously before acquiring the
 * workspace lock so leaving while another tab holds the lock never drops the uploaded folder name.
 */
export function adoptUploadedWorkspaceName(
  id: string,
  items: readonly UploadedNameItem[],
  deps: HydrateWorkspaceNameDeps,
): Promise<string | undefined> {
  if (deps.signal?.aborted) return Promise.resolve(undefined);
  const folderName = deriveUploadFolderName(
    items.map((item) => ({ path: item.path, hasData: item.data !== undefined })),
  );
  const hasRealHint = rememberedName(id, readWorkspaceHint(id));
  if (!hasRealHint && folderName && !readPendingWorkspaceName(id)) {
    savePendingWorkspaceName(id, folderName);
  }
  return withWorkspaceMetaQueue(
    id,
    async () => {
      if (deps.signal?.aborted) return undefined;
      const metaRead = await readMetaStrict(deps);
      if (!metaRead.ok || deps.signal?.aborted) return undefined;

      if (explicitWorkspaceName(metaRead.disk)) {
        clearPendingWorkspaceName(id);
        return undefined;
      }
      const hintName = rememberedName(id, readWorkspaceHint(id));
      if (hintName) {
        clearPendingIfReplacedOrDurable(id, hintName);
        return undefined;
      }

      const derived =
        folderName ??
        (await uploadedPackageJsonName(items)) ??
        packageJsonName(await deps.readPackageJson().catch(() => undefined));
      if (!derived || deps.signal?.aborted) return undefined;
      const latestHint = readWorkspaceHint(id);
      const latestName = rememberedName(id, latestHint);
      if (latestName) {
        clearPendingIfReplacedOrDurable(id, latestName);
        return undefined;
      }

      const freshRead = await readMetaStrict(deps);
      if (!freshRead.ok || deps.signal?.aborted) return undefined;
      if (explicitWorkspaceName(freshRead.disk)) {
        clearPendingWorkspaceName(id);
        return undefined;
      }

      const now = deps.now ? deps.now() : new Date();
      const meta = mergeDerivedWorkspaceName(freshRead.disk, derived, now, latestHint);
      saveWorkspaceHint(id, meta);
      if (freshRead.readable) await persistDerivedMeta(id, deps, meta, freshRead.version);
      return derived;
    },
    deps.signal,
  );
}
