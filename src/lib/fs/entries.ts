import { joinPath, parentPath } from "./path.ts";
import type { FileEntry, ProjectFs } from "./types.ts";

/** Writes entries under `root`, creating each parent directory once. */
export async function writeFiles(fs: ProjectFs, entries: Iterable<FileEntry>, root = ""): Promise<void> {
  const list = Array.from(entries);
  const dirs = new Set(list.map((entry) => parentPath(joinPath(root, entry.path))));
  await Promise.all(Array.from(dirs, (dir) => fs.mkdir(dir)));
  await Promise.all(
    list.map((entry) => fs.writeFile(joinPath(root, entry.path), entry.bytes, { mode: entry.mode })),
  );
}
