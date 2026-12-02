// The one door between the UI and a workspace's files. Paths are project-relative: plain
// `a/b.txt` names, never absolute, never with `.` or `..`. A path that is not, or that reaches
// outside the project through a symbolic link, is refused with ProjectPathError.
import type { Subscribable } from "@shaulavo/workbench/core";
import type { FilesystemVersion, Runtime } from "@waffle-os/runtime";
import type { SaveState } from "./persistence";
import { createWafflePathCrawler } from "./path-index";
import { createProjectFiles, type ProjectFiles } from "./project-files";
import type { DirEntry } from "./tree";
import { watchFilesystemEvents } from "./watch";

export type { SaveState };
export type { DirEntry } from "./tree";

/** A file or directory to put in the project. Without `data` it is an (empty) directory. */
export interface UploadItem {
  /** Relative to the directory being uploaded into, such as "images/logo.png". */
  readonly path: string;
  readonly data?: Blob;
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

/** A project file together with Waffle's exact monotonic version for CAS writes. */
export interface VersionedFile {
  readonly text: string;
  readonly version: FilesystemVersion;
  readonly byteLength: number;
}

/** `written: false` means the file no longer held the expected text; `current` is what it holds. */
export type WriteOutcome =
  | { readonly written: true }
  | { readonly written: false; readonly current: string | undefined };

/** Result of an atomic version-checked durable write backed by Waffle `writeFileDurable`. */
export type DurableWriteResult =
  | {
      readonly written: true;
      readonly nextRevision: FilesystemVersion;
      readonly durable: true;
    }
  | {
      readonly written: true;
      readonly nextRevision: FilesystemVersion;
      readonly durable: false;
      readonly durabilityError: string;
    }
  | {
      readonly written: false;
      readonly currentText: string | undefined;
      readonly currentRevision: FilesystemVersion | undefined;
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
  /** Reads a project file along with its exact Waffle `FilesystemVersion` for CAS saves. */
  readVersioned(path: string): Promise<VersionedFile | undefined>;
  /** A file's size in bytes, without reading it; undefined when it is missing or not a file. */
  size(path: string): Promise<number | undefined>;
  /** True when any entry (file, directory, symlink, or socket) occupies `path`. */
  exists(path: string): Promise<boolean>;
  /** Creates missing parent directories. */
  write(path: string, content: string | Uint8Array): Promise<void>;
  /**
   * Writes only when the file still holds `expected` (undefined: still does not exist), enforced
   * atomically inside Waffle's `RootedFilesystem` via `ifVersion` / `exclusive` and `requireDir`.
   */
  writeIfUnchanged(path: string, content: string, expected: string | undefined): Promise<WriteOutcome>;
  /**
   * Atomically compares `expectedVersion` (or `exclusive: true` when undefined) and commits
   * durably through Waffle's `RootedFilesystem.writeFileDurable`. Surfaces `durable: false` with
   * the applied live revision if checkpointing fails after the live VFS mutation applied, and
   * rejects when ownership was lost or the mutation never applied.
   */
  writeDurable(
    path: string,
    content: string,
    expectedVersion: FilesystemVersion | undefined,
  ): Promise<DurableWriteResult>;
  /** Writes a whole file set, such as a template or an imported repository. */
  writeMany(files: Readonly<Record<string, string | Uint8Array>>): Promise<void>;
  mkdir(path: string): Promise<void>;
  /** Removes a file or a directory with everything in it. */
  remove(path: string): Promise<void>;
  /**
   * Creates a file that does not exist yet (empty unless `content` is given). Throws
   * `DestinationExistsError` instead of replacing anything, enforced atomically inside Waffle.
   */
  create(path: string, content?: string | Uint8Array): Promise<void>;
  /**
   * Moves or renames a file or directory atomically inside Waffle's `RootedFilesystem`. Throws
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
  /** The whole project as a ZIP, without node_modules and .git. */
  exportZip(): Promise<Blob>;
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
   * `saved`: everything written so far, by anyone, has reached IndexedDB. `saving` from the
   * moment a write starts. `failed`: a flush failed, or another tab took the workspace.
   */
  readonly saveState: Subscribable<SaveState>;
  /** Resolves when everything written so far is saved. Rejects when saving failed. */
  saved(): Promise<void>;
  /** False once another tab took the workspace over: every write is refused from then on. */
  readonly writable: Subscribable<boolean>;
  dispose(): void;
}

export function createFileService(runtime: Runtime): ProjectFiles {
  return createProjectFiles(
    runtime.filesystem,
    ({ onUpdate, onStateChange }) =>
      watchFilesystemEvents(runtime, onUpdate, { resyncOnFirstOpen: true, onStateChange }),
    createWafflePathCrawler(runtime),
  );
}
