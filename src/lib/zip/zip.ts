import { zip, type AsyncZippable } from "fflate";
import { isPortablePath } from "../fs/path.ts";
import { DEFAULT_FILE_MODE, type FileEntry } from "../fs/types.ts";

/** Below this, deflate's overhead outweighs any saving, so the file is stored. */
const MIN_DEFLATE_BYTES = 64;
/** "Made by" Unix, so unzip tools honour the permission bits in the external attributes. */
const MADE_BY_UNIX = 3;

/**
 * A ZIP of `entries` with their Unix modes. fflate deflates the files in worker threads, which
 * beats per-file `CompressionStream` and keeps most of the work off the page's thread. Paths must
 * already follow the portable-path rule (`isPortablePath`); any other is refused instead of
 * writing a name that could escape on extract.
 */
export async function createZipBlob(entries: Iterable<FileEntry>, mtime = new Date()): Promise<Blob> {
  const files: AsyncZippable = {};
  for (const entry of entries) {
    if (!isPortablePath(entry.path)) throw new Error(`"${entry.path}" is not a portable file path`);
    const mode = (entry.mode ?? DEFAULT_FILE_MODE) & 0o7777;
    files[entry.path] = [
      entry.bytes,
      {
        level: entry.bytes.byteLength < MIN_DEFLATE_BYTES ? 0 : 6,
        mtime,
        os: MADE_BY_UNIX,
        attrs: ((0o100000 | mode) << 16) >>> 0,
      },
    ];
  }
  const bytes = await new Promise<Uint8Array>((resolve, reject) => {
    zip(files, (error, data) => (error ? reject(error) : resolve(data)));
  });
  return new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "application/zip" });
}
