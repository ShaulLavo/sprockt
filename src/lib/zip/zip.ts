import { deflate, deflateSync, Zip, ZipPassThrough } from "fflate";
import { isPortablePath } from "../fs/path.ts";
import { DEFAULT_FILE_MODE, type FileEntry } from "../fs/types.ts";

/** Below this, deflate's overhead outweighs any saving, so the file is stored. */
const MIN_DEFLATE_BYTES = 64;
/** fflate's own `zip()` cut-off: smaller files deflate in place, larger ones in a worker. */
const WORKER_DEFLATE_BYTES = 160_000;
const DEFLATE_LEVEL = 6;
/** "Made by" Unix, so unzip tools honour the permission bits in the external attributes. */
const MADE_BY_UNIX = 3;
/** fflate writes classic ZIP without ZIP64, so entry counts, sizes and offsets keep its limits. */
const MAX_ENTRIES = 0xffff;
const MAX_UINT32 = 0xffffffff;

export class ZipLimitError extends Error {}

/** A file deflated in one piece; `push` it once with `final` set. */
class DeflatedFile extends ZipPassThrough {
  constructor(filename: string) {
    super(filename);
    this.compression = 8;
  }

  protected override process(chunk: Uint8Array<ArrayBuffer>, final: boolean): void {
    if (chunk.byteLength < WORKER_DEFLATE_BYTES) {
      this.ondata(null, deflateSync(chunk, { level: DEFLATE_LEVEL }), final);
      return;
    }
    deflate(chunk, { level: DEFLATE_LEVEL }, (error, data) => this.ondata(error, data, final));
  }
}

/**
 * A ZIP of `entries` with their Unix modes. Each file goes in under its own name through fflate's
 * streaming `Zip`, so any portable name works, `__proto__` included. Paths must already follow
 * the portable-path rule (`isPortablePath`); any other is refused instead of writing a name that
 * could escape on extract. Throws `ZipLimitError` past the classic ZIP limits.
 */
export async function createZipBlob(entries: Iterable<FileEntry>, mtime = new Date()): Promise<Blob> {
  const files = Array.from(entries);
  checkEntries(files);
  const parts = await zipParts(files, mtime);
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  if (total > MAX_UINT32) throw new ZipLimitError("A ZIP export can be at most 4 GiB.");
  return new Blob(parts as Uint8Array<ArrayBuffer>[], { type: "application/zip" });
}

function checkEntries(files: readonly FileEntry[]): void {
  if (files.length > MAX_ENTRIES) {
    throw new ZipLimitError(
      `A ZIP export holds at most ${MAX_ENTRIES.toLocaleString("en-US")} files; this project has ${files.length.toLocaleString("en-US")}.`,
    );
  }
  for (const file of files) {
    if (!isPortablePath(file.path)) throw new Error(`"${file.path}" is not a portable file path`);
    if (file.bytes.byteLength >= MAX_UINT32) throw new ZipLimitError(`${file.path} is larger than 4 GiB.`);
  }
}

function zipParts(files: readonly FileEntry[], mtime: Date): Promise<Uint8Array[]> {
  return new Promise((resolve, reject) => {
    const parts: Uint8Array[] = [];
    const zip = new Zip((error, chunk, final) => {
      if (error) {
        reject(error);
        return;
      }
      parts.push(chunk);
      if (final) resolve(parts);
    });
    for (const file of files) addFile(zip, file, mtime);
    zip.end();
  });
}

function addFile(zip: Zip, entry: FileEntry, mtime: Date): void {
  const file =
    entry.bytes.byteLength < MIN_DEFLATE_BYTES
      ? new ZipPassThrough(entry.path)
      : new DeflatedFile(entry.path);
  file.mtime = mtime;
  file.os = MADE_BY_UNIX;
  file.attrs = ((0o100000 | ((entry.mode ?? DEFAULT_FILE_MODE) & 0o7777)) << 16) >>> 0;
  zip.add(file);
  file.push(entry.bytes, true);
}
