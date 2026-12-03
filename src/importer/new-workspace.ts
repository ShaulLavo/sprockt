// Writes a file set into a workspace and closes it again, so the workbench can open it the
// ordinary way. The GitHub importer, share links, and template seeding all use it.
//
// A workspace being written carries a marker (`state: "importing"` in /.sprockt/workspace.json),
// written first and cleared as the last step, after the final flush. A workspace that still has
// the marker was cut off; the landing page shows it with Retry and confirmed Delete. Sprockt
// never deletes a workspace on its own: failure or cancellation closes the writer and leaves
// the incomplete marker intact so Retry or explicit Delete owns cleanup.
import type { RootedFilesystem } from "@waffle-os/runtime";
import { mkdirp, publishFile, removeTree } from "../lib/fs/rooted";
import { PROJECT_ROOT } from "../workspace/paths";
import { INCOMPLETE, readMetaFile, updateMetaFile, type WorkspaceMeta } from "../workspace/metadata";

/** The project directory, relative to the workspace volume's root. */
const PROJECT_DIRECTORY = PROJECT_ROOT.slice(1);
/** Files written at once, to bound memory and requests in flight. */
const WRITE_BATCH = 8;

/** An exclusively owned writer for one workspace. */
export interface WorkspaceWriter {
  /** The workspace volume's root: metadata at `.sprockt/`, the project at `workspace/`. */
  readonly root: RootedFilesystem;
  dispose(): Promise<void>;
}

export interface NewWorkspaceDeps {
  /** Creates a workspace in the catalog under `name` and opens it for writing. */
  readonly createNew: (
    name: string,
    signal?: AbortSignal,
  ) => Promise<{ readonly id: string; readonly writer: WorkspaceWriter }>;
  /**
   * Opens an existing workspace under an exclusive lease without creating or stealing it.
   * Returns `"busy"` if another tab holds it, or `"missing"` if it does not exist.
   */
  readonly openExisting: (id: string, signal?: AbortSignal) => Promise<WorkspaceWriter | "busy" | "missing">;
}

export interface CreateOptions {
  readonly signal?: AbortSignal;
  /** Rewrite this incomplete workspace (Retry) instead of creating a new one. */
  readonly into?: string;
}

/** Retry was asked for a workspace that is not an unfinished import. Nothing was changed. */
export class NotIncompleteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotIncompleteError";
  }
}

/** Retry was asked for a workspace currently open in another tab. Nothing was changed. */
export class WorkspaceBusyError extends Error {
  constructor(id: string) {
    super(`Workspace ${id} is open in another tab`);
    this.name = "WorkspaceBusyError";
  }
}

/** Retry was asked for a workspace that does not exist. Nothing was changed. */
export class WorkspaceMissingError extends Error {
  constructor(id: string) {
    super(`Workspace ${id} was not found`);
    this.name = "WorkspaceMissingError";
  }
}

/** Retry was asked for a workspace whose recorded source or template does not match. Nothing was changed. */
export class RetrySourceMismatchError extends Error {
  constructor(id: string) {
    super(`Workspace ${id} does not match this retry request`);
    this.name = "RetrySourceMismatchError";
  }
}

/**
 * Writes `files` and `meta` into a new workspace (or, with `into`, back into an unfinished
 * one) and returns its id once every byte is flushed and the marker is cleared.
 */
export async function createWorkspaceWithFiles(
  files: Readonly<Record<string, string | Uint8Array>>,
  meta: WorkspaceMeta,
  deps: NewWorkspaceDeps,
  options: CreateOptions = {},
): Promise<string> {
  options.signal?.throwIfAborted();
  if (options.into) return rewriteIncomplete(options.into, files, meta, deps, options.signal);
  const { id, writer } = await deps.createNew(meta.name ?? "workspace", options.signal);
  return fill(id, writer, files, meta, options.signal);
}

function matchesRetryTarget(current: WorkspaceMeta, requested: WorkspaceMeta): boolean {
  if (current.source || requested.source) {
    if (current.source?.kind !== "github" || requested.source?.kind !== "github") return false;
    return (
      current.source.owner === requested.source.owner &&
      current.source.repo === requested.source.repo &&
      current.source.ref === requested.source.ref &&
      (current.source.subdir ?? "") === (requested.source.subdir ?? "") &&
      (current.template ?? "github") === (requested.template ?? "github")
    );
  }
  return (
    typeof current.template === "string" && current.template !== "" && current.template === requested.template
  );
}

async function clearProjectSubtree(writer: WorkspaceWriter, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  await removeTree(writer.root, PROJECT_DIRECTORY);
  await mkdirp(writer.root, PROJECT_DIRECTORY);
  signal?.throwIfAborted();
}

function parentOf(path: string): string | undefined {
  const slash = path.lastIndexOf("/");
  return slash > 0 ? path.slice(0, slash) : undefined;
}

/** Writes project files (paths relative to the project) below `workspace/`, creating folders. */
async function writeProjectFiles(
  root: RootedFilesystem,
  files: Readonly<Record<string, string | Uint8Array>>,
): Promise<void> {
  const entries = Object.entries(files);
  await mkdirp(root, PROJECT_DIRECTORY);
  for (let start = 0; start < entries.length; start += WRITE_BATCH) {
    const batch = entries.slice(start, start + WRITE_BATCH);
    // Each batch settles before the next starts, to bound what is in flight.
    // oxlint-disable-next-line no-await-in-loop
    await Promise.all(
      batch.map(async ([relative, content]) => {
        const path = `${PROJECT_DIRECTORY}/${relative}`;
        const parent = parentOf(path);
        if (parent) await mkdirp(root, parent);
        await publishFile(root, path, content, { durability: "visible" });
      }),
    );
  }
}

async function rewriteIncomplete(
  id: string,
  files: Readonly<Record<string, string | Uint8Array>>,
  meta: WorkspaceMeta,
  deps: NewWorkspaceDeps,
  signal: AbortSignal | undefined,
): Promise<string> {
  const writer = await deps.openExisting(id, signal);
  if (writer === "busy") throw new WorkspaceBusyError(id);
  if (writer === "missing") throw new WorkspaceMissingError(id);
  try {
    const current = await readMetaFile(writer.root);
    if (current?.state !== INCOMPLETE) {
      throw new NotIncompleteError(`Workspace ${id} is not an unfinished import`);
    }
    if (!matchesRetryTarget(current, meta)) {
      throw new RetrySourceMismatchError(id);
    }
    await clearProjectSubtree(writer, signal);
  } catch (error) {
    await close(writer);
    throw error;
  }
  return fill(id, writer, files, meta, signal);
}

async function fill(
  id: string,
  writer: WorkspaceWriter,
  files: Readonly<Record<string, string | Uint8Array>>,
  meta: WorkspaceMeta,
  signal: AbortSignal | undefined,
): Promise<string> {
  const { state: _ignored, ...complete } = meta;
  try {
    await writeMeta(writer, { ...complete, state: INCOMPLETE });
    signal?.throwIfAborted();
    await writeProjectFiles(writer.root, files);
    // The marker goes only once every file is durable: a crash before that leaves it in place.
    await writer.root.sync();
    signal?.throwIfAborted();
    await writeMeta(writer, complete);
  } catch (error) {
    await close(writer);
    throw error;
  }
  // Every byte is flushed and the marker is cleared: the workspace is complete even if closing fails.
  await close(writer);
  return id;
}

async function writeMeta(writer: WorkspaceWriter, meta: WorkspaceMeta): Promise<void> {
  // The writer holds the workspace exclusively; the write still lands only over what it read.
  await updateMetaFile(writer.root, () => meta);
}

async function close(writer: WorkspaceWriter): Promise<void> {
  await writer.dispose().catch(() => undefined);
}
