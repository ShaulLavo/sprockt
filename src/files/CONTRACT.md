# FileService contract

`src/files/service.ts` is the only door to a workspace's files. Paths are project-relative
(`src/main.ts`; the root is `""`). Every read, stat, and mutation executes through Waffle's
workspace-bound `RootedFilesystem` (`runtime.filesystem.bindRoot("/workspace")`).

| Member                                         | What it is for                                                                                                                                                                                                              |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `readdir(path)`                                | One directory level, folders first, with empty directories and `node_modules` / `.git`; `undefined` when it is missing or a file. Lazy trees use this.                                                                      |
| `readVersioned(path)`                          | Reads a file together with its exact Waffle `FilesystemVersion` and byte length for CAS saves.                                                                                                                              |
| `writeDurable(path, content, expectedVersion)` | Atomically compares `expectedVersion` (or `exclusive: true` when undefined) and commits durably via `rooted.writeFileDurable`, surfacing `durable: false` + `nextRevision` if checkpointing fails after live apply.         |
| `create(path, content?)`                       | Creates a file that does not exist. Throws `DestinationExistsError` instead of replacing anything, enforced atomically inside Waffle.                                                                                       |
| `move(from, to)`                               | Atomic no-replace rename or move inside Waffle's `RootedFilesystem`. Throws `DestinationExistsError` when the destination exists and `MoveIntoItselfError` for a destination inside the source, before anything is changed. |
| `upload(items, directory)`                     | Files and folders from outside, replacing files with the same path. Runs a whole-batch read-only preflight before writing any entry; skips unsafe paths and anything inside `node_modules` or `.git`.                       |
| `exportZip()`                                  | `{ blob, skipped }`: the whole project as a ZIP (the writer in `src/lib/zip`), without `node_modules` and `.git`. Names that are not portable (a backslash) are left out and listed in `skipped`.                           |
| `subscribe(listener)`                          | Like `revision` but says what changed (below).                                                                                                                                                                              |
| `size(path)`                                   | A file's size in bytes without reading it (via `rooted.stat(path, { follow: false })`); `undefined` when it is missing or not a file. Search skips large files with it.                                                     |

`subscribeEdits(listener)` calls back with the paths of each change made through this service
(the editor, the explorer, an upload), as soon as it is made. A change the shell, a program or
another tab made never arrives there. The dev-server task restarts a server on these and only
these, so a server that writes files when it starts cannot restart itself.

## `subscribe` events

`{ paths, reset, moves, removed }`, delivered after changes are coalesced over 50 ms.

- `paths`: created, changed or removed project paths, from this service and from the watcher
  (the shell, Bun, another tab).
- `reset`: events may have been lost (watcher overflow or reopen). Treat everything as changed.
- `moves`: made through `move`. **A folder move lists the folder and every file inside it**, each
  with its old and new path, so a buffer or draft for any descendant can follow its file.
- `removed`: made through `remove`. **Deleting a folder lists the folder and every file that was
  inside it**, so no open buffer stays attached to a path that no longer exists. Deletions made by
  the shell or another tab are not listed here; they arrive in `paths`.

Descendants are listed before the move or delete runs, so the lists hold files only (an empty
folder has nothing to follow).

## Rules every operation follows

- All reads and mutations execute on Waffle's `RootedFilesystem` bound to `/workspace`. Symlinks
  leading outside `/workspace` are refused inside Waffle's kernel lock; symlinks staying strictly
  inside `/workspace` may be traversed for existing files and real subdirectories, while creating
  new files or directories directly beneath a directory symlink is refused (`noCreateInSymlink: true`).
- Every mutating operation captures the nearest existing ancestor directory's `{ path, nodeId }`
  during preflight and passes it as `requireDir` into Waffle's atomic mutation lock. Deleting,
  recreating, or retargeting an ancestor directory mid-operation fails closed with `FolderGoneError`
  instead of resurrecting deleted folders or redirecting writes.
- Directory enumeration (`readdir`, and the descendant lists of `move` and `remove`) still uses
  Waffle's absolute listing, because published Waffle has no rooted one. It is bracketed by rooted
  `stat(follow: false)` calls and fails closed with `FolderGoneError` unless both name the same
  directory node. Switch to the Waffle VFS `RootedFilesystem.readdir` when Sprockt moves onto it.
- Project paths follow `isProjectPath` (`workspace/paths.ts`): `/` is the only separator and a
  backslash is a literal name character. Paths crossing to other systems (uploads, share links,
  ZIP export) follow `isPortablePath` (`lib/fs/path.ts`), which refuses backslashes.
- `upload` and `writeMany` run a whole-batch read-only preflight before writing the first byte, so
  a disallowed destination in the batch rejects with zero writes.

## Watcher

`watch.ts` reopens itself with a growing pause when Waffle ends or fails the watch. An overflow
ends that watch (Waffle treats it as terminal): everything is reported as changed and a new watch
is opened; repeated overflows keep backing off. Churn inside `node_modules` and `.git` is ignored;
the directory entries themselves are not.
