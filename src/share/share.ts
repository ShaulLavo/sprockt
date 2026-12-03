import { isPortablePath } from "../lib/fs/path.ts";
import type { FileEntry } from "../lib/fs/types.ts";
import { githubImportPath } from "../importer/github/source.ts";
import { ByteLimitError, compressBytes, decodeUtf8, decompressBytes, textEncoder } from "../lib/bytes.ts";

export type ShareFile = Pick<FileEntry, "path" | "bytes">;

export type EncodeShareResult =
  | { readonly ok: true; readonly fragment: string }
  | { readonly ok: false; readonly reason: "too-big"; readonly length: number; readonly maxLength: number }
  /** A file path that is not a clean workspace-relative path. */
  | { readonly ok: false; readonly reason: "invalid-path"; readonly path: string };

export type DecodeShareResult =
  | { readonly ok: true; readonly files: readonly ShareFile[] }
  | { readonly ok: false; readonly error: string };

export interface ShareOptions {
  /** Longest fragment produced, in characters. Links much longer than this break in chat apps and mail. */
  readonly maxLength?: number;
}

const SHARE_KEY = "share";
const DEFAULT_SHARE_MAX_LENGTH = 16 * 1024;
/** The longest fragment the decoder reads. `maxLength` above this is clamped, so every link we make decodes. */
const MAX_SHARE_FRAGMENT_LENGTH = 1024 * 1024;
/** Largest uncompressed payload, enforced on both sides so a crafted link cannot exhaust memory. */
const MAX_DECODED_BYTES = 8 * 1024 * 1024;
const DAMAGED: DecodeShareResult = { ok: false, error: "This share link is damaged." };

// Production has always used the blank marker and included every file.
const BLANK_BASE = "blank";
type EncodedFile = readonly [path: string, text: string] | readonly [path: string, base64: string, 1];

interface Payload {
  readonly t: typeof BLANK_BASE;
  readonly f: readonly EncodedFile[];
}

/**
 * Encodes a snapshot as a URL fragment (without the leading `#`), or reports
 * that it is too big to share as a link.
 */
export async function encodeShareFragment(
  files: readonly ShareFile[],
  options: ShareOptions = {},
): Promise<EncodeShareResult> {
  const maxLength = Math.min(options.maxLength ?? DEFAULT_SHARE_MAX_LENGTH, MAX_SHARE_FRAGMENT_LENGTH);
  const badPath = files.find((file) => !isPortablePath(file.path))?.path;
  if (badPath !== undefined) return { ok: false, reason: "invalid-path", path: badPath };
  const payload: Payload = { t: BLANK_BASE, f: files.map(encodeFile) };
  const json = textEncoder.encode(JSON.stringify(payload));
  // The decoder refuses payloads over this size, so check before compressing: a highly
  // repetitive workspace can compress into a short link that would never open.
  if (json.byteLength > MAX_DECODED_BYTES) {
    return { ok: false, reason: "too-big", length: Number.POSITIVE_INFINITY, maxLength };
  }
  const fragment = `${SHARE_KEY}=${toBase64Url(await compressBytes(json, "deflate-raw"))}`;
  if (fragment.length > maxLength)
    return { ok: false, reason: "too-big", length: fragment.length, maxLength };
  return { ok: true, fragment };
}

function encodeFile({ path, bytes }: ShareFile): EncodedFile {
  const text = decodeUtf8(bytes);
  return text === undefined ? [path, toBase64Url(bytes), 1] : [path, text];
}

/** Decodes a fragment from `encodeShareFragment`. Accepts it with or without `#`, or a whole URL. */
export async function decodeShareFragment(input: string): Promise<DecodeShareResult> {
  // Check the size before parsing or base64-decoding anything.
  if (input.length > MAX_SHARE_FRAGMENT_LENGTH * 2) return TOO_MUCH;
  const data = shareData(input);
  if (data === undefined) return { ok: false, error: "This link has no shared project in it." };
  if (SHARE_KEY.length + 1 + data.length > MAX_SHARE_FRAGMENT_LENGTH) return TOO_MUCH;
  const compressed = fromBase64Url(data);
  if (!compressed) return DAMAGED;
  const json = await inflate(compressed);
  if (typeof json !== "string") return json;
  return parsePayload(json);
}

const TOO_MUCH: DecodeShareResult = { ok: false, error: "This share link holds too much data." };

function shareData(input: string): string | undefined {
  const hash = input.includes("#") ? input.slice(input.indexOf("#") + 1) : input;
  const params = new URLSearchParams(hash);
  return params.get(SHARE_KEY) ?? undefined;
}

async function inflate(compressed: Uint8Array): Promise<string | DecodeShareResult> {
  try {
    const bytes = await decompressBytes(compressed, "deflate-raw", MAX_DECODED_BYTES);
    return decodeUtf8(bytes) ?? DAMAGED;
  } catch (error) {
    if (error instanceof ByteLimitError) return TOO_MUCH;
    return DAMAGED;
  }
}

/** Validates every field before using it: any JSON value can arrive here. */
function parsePayload(json: string): DecodeShareResult {
  const payload = parseJson(json);
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return DAMAGED;
  if (!("t" in payload) || payload.t !== BLANK_BASE || !("f" in payload) || !Array.isArray(payload.f)) {
    return DAMAGED;
  }
  if ("d" in payload) return DAMAGED;
  const files: ShareFile[] = [];
  for (const item of payload.f) {
    const file = decodeFile(item);
    if (!file) return DAMAGED;
    files.push(file);
  }
  return { ok: true, files };
}

function parseJson(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

function decodeFile(item: unknown): ShareFile | undefined {
  if (!Array.isArray(item) || item.length < 2 || item.length > 3) return undefined;
  const [path, content, binary]: readonly unknown[] = item;
  if (typeof path !== "string" || !isPortablePath(path) || typeof content !== "string") return undefined;
  if (item.length === 2) return { path, bytes: textEncoder.encode(content) };
  if (binary !== 1) return undefined;
  const bytes = fromBase64Url(content);
  return bytes ? { path, bytes } : undefined;
}

function toBase64Url(bytes: Uint8Array): string {
  return bytes.toBase64({ alphabet: "base64url", omitPadding: true });
}

/** Decodes base64url (padding optional), or returns `undefined` for malformed input. */
function fromBase64Url(text: string): Uint8Array | undefined {
  try {
    return Uint8Array.fromBase64(text, { alphabet: "base64url" });
  } catch {
    return undefined;
  }
}

/** A link that imports (forks) a GitHub repository into a new workspace. */
export function forkFromGitHubUrl(
  origin: string,
  owner: string,
  repo: string,
  ref = "",
  subdir = "",
): string {
  return new URL(githubImportPath(owner, repo, ref, subdir), origin).toString();
}
