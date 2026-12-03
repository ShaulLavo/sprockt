/** Test-only: gzipped tarballs shaped like GitHub's codeload archives, packed with modern-tar. */
import { gzipSync } from "node:zlib";
import { packTar, type TarEntry } from "modern-tar";

export const FIXTURE_COMMIT = "0123456789abcdef0123456789abcdef01234567";

const encoder = new TextEncoder();

export function tarFile(name: string, body: string | Uint8Array, mode = 0o664): TarEntry {
  const bytes = typeof body === "string" ? encoder.encode(body) : body;
  return { header: { name, type: "file", size: bytes.byteLength, mode }, body: bytes };
}

export function tarDir(name: string): TarEntry {
  return { header: { name, type: "directory", size: 0, mode: 0o775 } };
}

/** A pax global header, which `git archive` writes first with the commit id in `comment`. */
export function paxGlobalHeader(records: Readonly<Record<string, string>>): TarEntry {
  const body = encoder.encode(
    Object.entries(records)
      .map(([key, value]) => paxRecord(key, value))
      .join(""),
  );
  return { header: { name: "pax_global_header", type: "pax-global-header", size: body.byteLength }, body };
}

/** `"<length> <key>=<value>\n"`, where the length counts the whole record, its own digits included. */
function paxRecord(key: string, value: string): string {
  const rest = encoder.encode(` ${key}=${value}\n`).byteLength;
  let length = rest + 1;
  while (rest + String(length).length !== length) length = rest + String(length).length;
  return `${length} ${key}=${value}\n`;
}

export async function tarGz(entries: readonly TarEntry[]): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(gzipSync(await packTar(entries)));
}

/** A codeload-style archive: the commit in a global pax header, every file under one `root` folder. */
export function codeloadArchive(
  root: string,
  files: Readonly<Record<string, string>>,
  extra: readonly TarEntry[] = [],
): Promise<Uint8Array<ArrayBuffer>> {
  const fileEntries = Object.entries(files).map(([path, text]) => tarFile(`${root}/${path}`, text));
  return tarGz([paxGlobalHeader({ comment: FIXTURE_COMMIT }), tarDir(`${root}/`)].concat(fileEntries, extra));
}
