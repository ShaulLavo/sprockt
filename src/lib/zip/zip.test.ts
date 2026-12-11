import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import * as fflate from "fflate";
import { unzipSync } from "fflate";
import type { FileEntry } from "../fs/types.ts";
import { textEncoder } from "../bytes.ts";
import { createZipBlob, ZipLimitError } from "./zip.ts";

const file = (path: string, content: string | Uint8Array, mode?: number): FileEntry => ({
  path,
  bytes: typeof content === "string" ? textEncoder.encode(content) : content,
  mode,
});

function randomBytes(size: number): Uint8Array {
  const out = new Uint8Array(size);
  for (let offset = 0; offset < size; offset += 65536)
    crypto.getRandomValues(out.subarray(offset, offset + 65536));
  return out;
}

async function zipBytes(entries: readonly FileEntry[]): Promise<Uint8Array> {
  return new Uint8Array(await (await createZipBlob(entries)).arrayBuffer());
}

/** Unix modes from the central directory, by name. */
function centralModes(zip: Uint8Array): Map<string, number> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const end = zip.byteLength - 22;
  expect(view.getUint32(end, true)).toBe(0x06054b50);
  let offset = view.getUint32(end + 16, true);
  const modes = new Map<string, number>();
  for (let i = 0; i < view.getUint16(end + 10, true); i++) {
    expect(view.getUint32(offset, true)).toBe(0x02014b50);
    const nameLength = view.getUint16(offset + 28, true);
    const name = new TextDecoder().decode(zip.subarray(offset + 46, offset + 46 + nameLength));
    modes.set(name, (view.getUint32(offset + 38, true) >>> 16) & 0o7777);
    offset += 46 + nameLength + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
  }
  return modes;
}

/** Files by name, read from the central directory with node:zlib: a reader independent of fflate. */
function independentUnzip(zip: Uint8Array): Map<string, string> {
  const archive = Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
  const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const files = new Map<string, string>();
  let offset = archive.readUInt32LE(end + 16);
  for (let index = 0; index < archive.readUInt16LE(end + 10); index += 1) {
    const method = archive.readUInt16LE(offset + 10);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const nameLength = archive.readUInt16LE(offset + 28);
    const local = archive.readUInt32LE(offset + 42);
    const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const data = archive.subarray(start, start + compressedSize);
    files.set(name, (method === 8 ? inflateRawSync(data) : data).toString("utf8"));
    offset += 46 + nameLength + archive.readUInt16LE(offset + 30) + archive.readUInt16LE(offset + 32);
  }
  return files;
}

/** Replaces fflate's worker launch: call `id` gets `launch(id, callback)`; terminations are recorded. */
async function withFakeWorkers(
  launch: (id: number, callback: fflate.FlateCallback) => void,
  run: (terminated: number[]) => Promise<void>,
): Promise<void> {
  const terminated: number[] = [];
  let calls = 0;
  const deflate = spyOn(fflate, "deflate").mockImplementation(((
    _data: Uint8Array,
    _options: fflate.AsyncDeflateOptions,
    callback: fflate.FlateCallback,
  ): fflate.AsyncTerminable => {
    const id = calls++;
    launch(id, callback);
    return () => {
      terminated.push(id);
    };
  }) as typeof fflate.deflate);
  try {
    await run(terminated);
  } finally {
    deflate.mockRestore();
  }
}

const largeFiles = (count: number) =>
  Array.from({ length: count }, (_, index) => file(`big/${index}.bin`, new Uint8Array(200_000)));

describe("createZipBlob", () => {
  const entries = [
    file("README.md", "# Hello\n".repeat(50)),
    file("src/main.ts", "console.log('hi')\n"),
    file("src/ünïcødé 名前.txt", "utf-8 names"),
    file("bin/run.sh", "#!/bin/sh\necho run\n", 0o755),
    file("empty.txt", ""),
    file("random.bin", randomBytes(5000)),
    // Over the size fflate deflates in a worker thread.
    file("big.txt", "a fairly compressible line of text\n".repeat(10_000)),
  ];

  test("round-trips names, bytes and Unix modes", async () => {
    const blob = await createZipBlob(entries);
    expect(blob.type).toBe("application/zip");
    const zip = new Uint8Array(await blob.arrayBuffer());
    const unzipped = unzipSync(zip);
    expect(Object.keys(unzipped).toSorted()).toEqual(entries.map((entry) => entry.path).toSorted());
    for (const entry of entries) expect(unzipped[entry.path]).toEqual(new Uint8Array(entry.bytes));
    const modes = centralModes(zip);
    expect(modes.get("bin/run.sh")).toBe(0o755);
    expect(modes.get("README.md")).toBe(0o644);
  });

  test("names that are Object.prototype properties are written like any other", async () => {
    const names = ["__proto__", "constructor", "toString", "normal.txt", "dir/__proto__"];
    const zip = await zipBytes(names.map((name) => file(name, `${name} body`.repeat(10))));
    const unzipped = independentUnzip(zip);
    expect(Array.from(unzipped.keys())).toEqual(names);
    for (const name of names) expect(unzipped.get(name)).toBe(`${name} body`.repeat(10));
  });

  test("holds 65,535 files and refuses 65,536 instead of writing an empty archive", async () => {
    const empties = Array.from({ length: 65_536 }, (_, index) => file(`f/${index}`, ""));
    const full = await zipBytes(empties.slice(0, 65_535));
    expect(new DataView(full.buffer).getUint16(full.byteLength - 12, true)).toBe(65_535);
    const error = await createZipBlob(empties).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ZipLimitError);
    expect((error as Error).message).toContain("at most 65,535 files");
  }, 60_000); // Hang cap only.

  test("a worker-deflated file ahead of 65,000 small files", async () => {
    const bigText = "a line that a worker deflates\n".repeat(10_000);
    const big = file("big.txt", bigText);
    const smalls: FileEntry[] = Array.from({ length: 65_000 }, (_, index) =>
      file(`s/${index}.txt`, `small file ${index}, long enough to be deflated\n`),
    );
    const unzipped = unzipSync(await zipBytes([big].concat(smalls)));
    expect(Object.keys(unzipped)).toHaveLength(65_001);
    expect(new TextDecoder().decode(unzipped["big.txt"])).toBe(bigText);
    expect(new TextDecoder().decode(unzipped["s/64999.txt"])).toContain("small file 64999");
  }, 60_000); // Hang cap only.

  test("a worker failure stops the other workers and rejects the export", async () => {
    const terminated: number[] = [];
    let calls = 0;
    const crashed = Object.assign(new Error("worker crashed"), { code: 0 });
    const deflate = spyOn(fflate, "deflate").mockImplementation(((
      _data: Uint8Array,
      _options: fflate.AsyncDeflateOptions,
      callback: fflate.FlateCallback,
    ): fflate.AsyncTerminable => {
      const id = calls++;
      if (id === 1) queueMicrotask(() => callback(crashed, new Uint8Array()));
      return () => {
        terminated.push(id);
      };
    }) as typeof fflate.deflate);
    try {
      const large = ["a.bin", "b.bin"].map((path) => file(path, new Uint8Array(200_000)));
      await expect(createZipBlob(large)).rejects.toThrow("worker crashed");
      expect(terminated).toEqual([0]);
    } finally {
      deflate.mockRestore();
    }
  });

  test("a worker that fails to start stops the ones already running and rejects", async () => {
    await withFakeWorkers(
      (id) => {
        if (id === 1) throw new Error("no worker for you");
      },
      async (terminated) => {
        await expect(createZipBlob(largeFiles(2))).rejects.toThrow("no worker for you");
        expect(terminated).toEqual([0]);
      },
    );
  });

  test("a replacement worker that fails to start stops the rest and rejects", async () => {
    let refilling = false;
    const started: number[] = [];
    await withFakeWorkers(
      (id, callback) => {
        if (refilling) throw new Error("no replacement worker");
        started.push(id);
        if (id !== 0) return;
        queueMicrotask(() => {
          refilling = true;
          callback(null, new Uint8Array(1));
        });
      },
      async (terminated) => {
        // More files than workers, so the first one to finish starts a replacement.
        await expect(createZipBlob(largeFiles(9))).rejects.toThrow("no replacement worker");
        expect(terminated.toSorted((a, b) => a - b)).toEqual(started.slice(1));
      },
    );
  }, 10_000); // Hang cap only: before the fix the export never settled.

  test("an empty ZIP is valid", async () => {
    const zip = await zipBytes([]);
    expect(zip.byteLength).toBe(22);
    expect(unzipSync(zip)).toEqual({});
  });

  test("refuses paths that are not portable", async () => {
    await Promise.all(
      ["../evil", "", "a\\b", "/abs"].map((path) =>
        expect(createZipBlob([file(path, "x")])).rejects.toThrow("not a portable file path"),
      ),
    );
  });

  test("the system unzip accepts it", async () => {
    const which = Bun.spawnSync(["which", "unzip"]);
    if (which.exitCode !== 0) return;
    const dir = mkdtempSync(join(tmpdir(), "sprockt-zip-"));
    try {
      const path = join(dir, "out.zip");
      writeFileSync(path, await zipBytes(entries));
      const result = Bun.spawnSync(["unzip", "-t", path]);
      expect(result.stdout.toString()).toContain("No errors detected");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
