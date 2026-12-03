// The one door between the UI and a workspace's files. Paths are project-relative: plain
// `a/b.txt` names, never absolute, never with `.` or `..`. A path that is not, or that reaches
// outside the project through a symbolic link, is refused with ProjectPathError.
import type { Subscribable } from "@shaulavo/workbench/core";
import type { RootedFilesystem, Runtime } from "@waffle-os/runtime";
import { PROJECT_ROOT } from "../workspace/paths";
import type { SaveState } from "./persistence";
import { createRootedPathCrawler } from "./path-index";
import { createProjectFiles, type ProjectFiles, type ProjectRoot } from "./project-files";
import type { DirEntry } from "./tree";
import { watchRoot } from "./watch";

export type { SaveState };
export type { DirEntry } from "./tree";

/** A file or directory to put in the project. Without `data` it is an (empty) directory. */
export interface UploadItem {
  /** Relative to the directory being uploaded into, such as "images/logo.png". */
  readonly path: string;
  readonly data?: Blob;
}

interface ExportZipResult {
  readonly blob: Blob;
  /** Project paths left out because they are not portable (see `isPortablePath`). */
  readonly skipped: readonly string[];
}

export interface UploadResult {
  /** Project paths of the files and directories that were written. */
  readonly written: string[];
  /** Items left out: unsafe paths, and anything inside `node_modules` or `.git`. */
  readonly skipped: number;
}

/** What changed since the last notification. Delivered after changes are coalesced over 50 ms. */
export interface FileChange {
  /** Project paths that were created, changed or removed. Empty after a `reset`. */
  readonly paths: readonly string[];
  /** Events may have been lost (watcher overflow or reopen): treat everything as changed. */
  readonly reset: boolean;
  /**
   * Renames and moves made through `FileService.move`, in the order they happened, so open tabs
   * can follow their file. Moving a folder lists the folder itself, then every file inside it,
   * each with its old and new path. `operation` is the same for one `move` call and grows with
   * every call: apply the first entry of an operation once, the others describe it.
   */
  readonly moves: readonly { readonly from: string; readonly to: string; readonly operation: number }[];
  /**
   * Paths deleted through `FileService.remove`. Deleting a folder lists the folder itself and every
   * file that was inside it, so no open buffer is left attached to a path that no longer exists.
   * Changes made by the shell or another tab are not listed here: they arrive in `paths`.
   */
  readonly removed: readonly string[];
}

/**
 * A file's entry version (Waffle's `EntryVersion`) as one opaque string, so editor code can
 * compare revisions with `===`. Only the file service reads what is inside.
 */
export type FileRevision = string;

/** A project file together with the revision a conditional save compares against. */
export interface VersionedFile {
  readonly text: string;
  readonly version: FileRevision;
  readonly byteLength: number;
}

/**
 * Result of a version-checked durable save (`replaceContent`/`replaceFile` with
 * `durability: "durable"`). Written means committed: Waffle returned its receipt, or
 * `reconcile` found the operation committed after an uncertain failure.
 */
export type DurableWriteResult =
  | {
      readonly written: true;
      readonly nextRevision: FileRevision;
    }
  | {
      readonly written: false;
      readonly currentText: string | undefined;
      readonly currentRevision: FileRevision | undefined;
    };

export interface FileService {
  /** Project files, without node_modules and .git. */
  list(options?: { readonly signal?: AbortSignal }): Promise<readonly string[]>;
  /**
   * The entries directly inside a directory, folders first, or undefined when it does not exist
   * (or is a file). Unlike `list` it includes empty directories and `node_modules` / `.git`.
   * One level at a time keeps big trees cheap.
   */
  readdir(path: string): Promise<DirEntry[] | undefined>;
  read(path: string): Promise<string | undefined>;
  readBytes(path: string): Promise<Uint8Array | undefined>;
  /** Reads a project file along with its entry version, for conditional saves. */
  readVersioned(path: string): Promise<VersionedFile | undefined>;
  /** A file's size in bytes, without reading it; undefined when it is missing or not a file. */
  size(path: string): Promise<number | undefined>;
  /** True when any entry (file, directory, symlink, or socket) occupies `path`. */
  exists(path: string): Promise<boolean>;
  /** Creates missing parent directories. */
  write(path: string, content: string | Uint8Array): Promise<void>;
  /**
   * Replaces the file only if it is still at `expectedVersion` (or creates it only if there is
   * none, when undefined), and commits durably. Rejects when the outcome is a failure or
   * unknown, or ownership was lost.
   */
  writeDurable(
    path: string,
    content: string,
    expectedVersion: FileRevision | undefined,
  ): Promise<DurableWriteResult>;
  /** Writes a whole file set, such as a template or an imported repository. */
  writeMany(files: Readonly<Record<string, string | Uint8Array>>): Promise<void>;
  mkdir(path: string): Promise<void>;
  /** Removes a file or a directory with everything in it. */
  remove(path: string): Promise<void>;
  /**
   * Creates a file that does not exist yet (empty unless `content` is given). Throws
   * `DestinationExistsError` instead of replacing anything (an exclusive publication).
   */
  create(path: string, content?: string | Uint8Array): Promise<void>;
  /**
   * Moves or renames a file or directory with a no-replace `rename`. Throws
   * `DestinationExistsError` when the destination exists and `MoveIntoItselfError` for a
   * destination inside the source, before anything is changed.
   */
  move(from: string, to: string): Promise<void>;
  /**
   * Puts files and folders from outside (a drop, a file picker) into `directory` ("" is the
   * project root), creating folders as needed and replacing files that already exist. One change
   * notification for the whole batch.
   */
  upload(items: readonly UploadItem[], directory: string): Promise<UploadResult>;
  /**
   * The whole project as a ZIP, without node_modules and .git. Files whose names other systems
   * would misread (a backslash) are left out and listed in `skipped` instead of failing the export.
   */
  exportZip(): Promise<ExportZipResult>;
  /** Like `revision`, but says what changed, so a view can refresh only that. Returns an unsubscribe. */
  subscribe(listener: (change: FileChange) => void): () => void;
  /**
   * Calls back with the paths of each change made through this service (the editor, the
   * explorer, an upload), as soon as it is made. A change the shell, a program or another tab
   * made never arrives here: `subscribe` cannot tell who wrote a file, and what reacts to a
   * person's edit must not react to a program's output. Returns an unsubscribe.
   */
  subscribeEdits(listener: (paths: readonly string[]) => void): () => void;
  /** Changes whenever the project's files may have changed; read it to re-run a listing. */
  readonly revision: Subscribable<number>;
  /** Changes only when the set of project file paths may have changed, skipping content-only edits. */
  readonly pathRevision: Subscribable<number>;
  /**
   * `saved`: Waffle's durable watermark covers every change seen, by anyone. `saving` from the
   * moment a write starts. `failed`: a commit failed, or another tab took the workspace.
   */
  readonly saveState: Subscribable<SaveState>;
  /**
   * Resolves when everything written before the call is durable, without forcing a commit: it
   * waits for Waffle's own. Rejects when saving failed.
   */
  saved(): Promise<void>;
  /** False once another tab took the workspace over: every write is refused from then on. */
  readonly writable: Subscribable<boolean>;
  dispose(): void;
}

/**
 * The project's `RootedFilesystem`, bound at `/workspace`. Absolute symbolic links are refused:
 * they name places in the guest's namespace, which the IDE never reaches.
 */
function projectRoot(runtime: Runtime): ProjectRoot {
  let bound: Promise<RootedFilesystem> | undefined;
  const bind = (): Promise<RootedFilesystem> => {
    const binding = runtime.filesystem.root(PROJECT_ROOT, { absoluteSymlinks: "reject" });
    binding.catch(() => {
      if (bound === binding) bound = undefined;
    });
    return binding;
  };
  return {
    current: () => (bound ??= bind()),
    reacquire() {
      void bound?.then((root) => root.close()).catch(() => {});
      bound = undefined;
    },
  };
}

export function createFileService(runtime: Runtime): ProjectFiles {
  const project = projectRoot(runtime);
  return createProjectFiles(
    project,
    (callbacks) => watchRoot({ ...callbacks, resyncOnFirstOpen: true }),
    createRootedPathCrawler(() => project.current()),
  );
}
