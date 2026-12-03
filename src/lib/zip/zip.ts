import { type AsyncTerminable, deflate, type FlateError, deflateSync, Zip, ZipPassThrough } from "fflate";
import { isPortablePath } from "../fs/path.ts";
import { DEFAULT_FILE_MODE, type FileEntry } from "../fs/types.ts";

/** Below this, deflate's overhead outweighs any saving, so the file is stored. */
const MIN_DEFLATE_BYTES = 64;
/** fflate's own `zip()` cut-off: smaller files deflate in place, larger ones in a worker. */
const WORKER_DEFLATE_BYTES = 160_000;
/** Workers deflating at once; each one is a fresh thread with its own copy of the bytes. */
const MAX_WORKERS = Math.max(2, Math.min(globalThis.navigator?.hardwareConcurrency || 4, 8));
const DEFLATE_LEVEL = 6;
/** "Made by" Unix, so unzip tools honour the permission bits in the external attributes. */
const MADE_BY_UNIX = 3;
/** fflate writes classic ZIP without ZIP64, so entry counts, sizes and offsets keep its limits. */
const MAX_ENTRIES = 0xffff;
const MAX_UINT32 = 0xffffffff;

export class ZipLimitError extends Error {}

/**
 * A file deflated in one piece, from bytes a worker already deflated or in place. `push` it once
 * with `final` set; it always finishes synchronously. fflate's `Zip` releases entries queued
 * behind an unfinished one recursively, so a single worker-backed entry ahead of tens of
 * thousands of files would overflow the stack when it finished.
 */
class DeflatedFile extends ZipPassThrough {
  constructor(
    filename: string,
    private readonly deflated: Uint8Array<ArrayBuffer> | undefined,
  ) {
    super(filename);
    this.compression = 8;
  }

  protected override process(chunk: Uint8Array<ArrayBuffer>, final: boolean): void {
    this.ondata(null, this.deflated ?? deflateSync(chunk, { level: DEFLATE_LEVEL }), final);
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
  const deflated = await deflateLargeFiles(files);
  const parts = zipParts(files, deflated, mtime);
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

/**
 * Deflates the large files in a few workers at a time. The first failure, whether a worker
 * reports it or fails to start, stops every worker still running and rejects.
 */
function deflateLargeFiles(files: readonly FileEntry[]): Promise<Map<FileEntry, Uint8Array<ArrayBuffer>>> {
  const large = files.filter((file) => file.bytes.byteLength >= WORKER_DEFLATE_BYTES);
  const deflated = new Map<FileEntry, Uint8Array<ArrayBuffer>>();
  const running = new Set<AsyncTerminable>();
  let next = 0;
  return new Promise((resolve, reject) => {
    const fail = (error: unknown): void => {
      next = large.length;
      for (const terminate of running) terminate();
      running.clear();
      reject(error);
    };
    const settle = (
      task: AsyncTerminable,
      file: FileEntry,
      error: FlateError | null,
      data: Uint8Array<ArrayBuffer>,
    ): void => {
      if (!running.delete(task)) return;
      if (error) {
        fail(error);
        return;
      }
      deflated.set(file, data);
      if (running.size === 0 && next >= large.length) resolve(deflated);
      startNext();
    };
    const startNext = (): void => {
      const file = large[next++];
      if (!file) return;
      try {
        const task: AsyncTerminable = deflate(file.bytes, { level: DEFLATE_LEVEL }, (error, data) =>
          settle(task, file, error, data),
        );
        running.add(task);
      } catch (error) {
        fail(error);
      }
    };
    if (large.length === 0) resolve(deflated);
    for (let i = 0; i < MAX_WORKERS; i++) startNext();
  });
}

/** Every entry finishes synchronously, so the archive is complete when this returns. */
function zipParts(
  files: readonly FileEntry[],
  deflated: ReadonlyMap<FileEntry, Uint8Array<ArrayBuffer>>,
  mtime: Date,
): Uint8Array[] {
  const parts: Uint8Array[] = [];
  let failure: Error | null = null;
  let done = false;
  const zip = new Zip((error, chunk, final) => {
    if (error) {
      failure ??= error;
      return;
    }
    parts.push(chunk);
    done ||= final;
  });
  for (const file of files) addFile(zip, file, deflated.get(file), mtime);
  zip.end();
  if (failure) throw failure;
  if (!done) throw new Error("The ZIP writer did not finish.");
  return parts;
}

function addFile(
  zip: Zip,
  entry: FileEntry,
  deflated: Uint8Array<ArrayBuffer> | undefined,
  mtime: Date,
): void {
  const file =
    entry.bytes.byteLength < MIN_DEFLATE_BYTES
      ? new ZipPassThrough(entry.path)
      : new DeflatedFile(entry.path, deflated);
  file.mtime = mtime;
  file.os = MADE_BY_UNIX;
  file.attrs = ((0o100000 | ((entry.mode ?? DEFAULT_FILE_MODE) & 0o7777)) << 16) >>> 0;
  zip.add(file);
  file.push(entry.bytes, true);
}
