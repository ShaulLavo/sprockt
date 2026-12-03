import { Zip, ZipDeflate, ZipPassThrough } from "fflate";
import { isPortablePath } from "../fs/path.ts";
import { DEFAULT_FILE_MODE, type FileEntry } from "../fs/types.ts";

/** Below this, deflate's overhead outweighs any saving. */
const MIN_DEFLATE_BYTES = 64;
/** "Made by" Unix, so unzip tools honour the permission bits in the external attributes. */
const MADE_BY_UNIX = 3;

/**
 * A ZIP of `entries` with their Unix modes. Paths must already follow the portable-path rule
 * (`isPortablePath`); this refuses any other instead of writing a name that could escape on extract.
 */
export function createZipBlob(entries: Iterable<FileEntry>, date = new Date()): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const parts: Uint8Array<ArrayBuffer>[] = [];
    const zip = new Zip((error, chunk, final) => {
      if (error) {
        reject(error);
        return;
      }
      parts.push(chunk as Uint8Array<ArrayBuffer>);
      if (final) resolve(new Blob(parts, { type: "application/zip" }));
    });
    for (const entry of entries) addFile(zip, entry, date);
    zip.end();
  });
}

function addFile(zip: Zip, entry: FileEntry, mtime: Date): void {
  if (!isPortablePath(entry.path)) throw new Error(`"${entry.path}" is not a portable file path`);
  const attributes = {
    mtime,
    os: MADE_BY_UNIX,
    attrs: ((0o100000 | ((entry.mode ?? DEFAULT_FILE_MODE) & 0o7777)) << 16) >>> 0,
  };
  const file =
    entry.bytes.byteLength < MIN_DEFLATE_BYTES
      ? new ZipPassThrough(entry.path)
      : new ZipDeflate(entry.path, { level: 6 });
  Object.assign(file, attributes);
  zip.add(file);
  file.push(entry.bytes, true);
}
