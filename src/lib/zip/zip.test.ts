import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import type { FileEntry } from "../fs/types.ts";
import { textEncoder } from "../bytes.ts";
import { createZipBlob } from "./zip.ts";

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

describe("createZipBlob", () => {
  const entries = [
    file("README.md", "# Hello\n".repeat(50)),
    file("src/main.ts", "console.log('hi')\n"),
    file("src/ünïcødé 名前.txt", "utf-8 names"),
    file("bin/run.sh", "#!/bin/sh\necho run\n", 0o755),
    file("empty.txt", ""),
    file("random.bin", randomBytes(5000)),
  ];

  test("round-trips names, bytes and Unix modes", async () => {
    const blob = await createZipBlob(entries);
    expect(blob.type).toBe("application/zip");
    const zip = new Uint8Array(await blob.arrayBuffer());
    const unzipped = unzipSync(zip);
    expect(Object.keys(unzipped).sort()).toEqual(entries.map((entry) => entry.path).sort());
    for (const entry of entries) expect(unzipped[entry.path]).toEqual(new Uint8Array(entry.bytes));
    const modes = centralModes(zip);
    expect(modes.get("bin/run.sh")).toBe(0o755);
    expect(modes.get("README.md")).toBe(0o644);
  });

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
