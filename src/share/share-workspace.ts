// Between a live workspace and a share link: snapshot the files for a link, and turn a link back
// into the file set of a new workspace.
import type { FileService } from "../files/service";
import { COPY, fill } from "../importer/copy";
import { isMetaPath } from "../workspace/metadata";
import { decodeShareFragment, encodeShareFragment, type EncodeShareResult, type ShareFile } from "./share";

/** The share page's path; the snapshot rides in the fragment, which never reaches a server. */
export const SHARE_PATH = "/s";

export type ShareSource = Pick<FileService, "list" | "readBytes">;

async function snapshotFiles(source: ShareSource): Promise<ShareFile[]> {
  const paths = (await source.list()).filter((path) => !isMetaPath(path));
  const read = await Promise.all(
    paths.map(async (path) => {
      const bytes = await source.readBytes(path);
      return bytes ? { path, bytes } : undefined;
    }),
  );
  return read.filter((file) => file !== undefined);
}

export type ShareLinkResult =
  | (EncodeShareResult & { readonly ok: false })
  | { readonly ok: true; readonly url: string };

/** A share link for the workspace, or why there cannot be one. */
export async function createShareLink(source: ShareSource, origin: string): Promise<ShareLinkResult> {
  const encoded = await encodeShareFragment(await snapshotFiles(source));
  if (!encoded.ok) return encoded;
  return { ok: true, url: `${origin}${SHARE_PATH}#${encoded.fragment}` };
}

export type ShareOutcome =
  | { readonly kind: "link"; readonly url: string }
  | { readonly kind: "error"; readonly message: string };

/**
 * What the Share control shows: a link, or a sentence saying why there is none. Never rejects:
 * a failed read or encode becomes an error the visitor sees and can retry.
 */
export async function prepareShare(source: ShareSource, origin: string): Promise<ShareOutcome> {
  try {
    const result = await createShareLink(source, origin);
    if (result.ok) return { kind: "link", url: result.url };
    if (result.reason === "too-big") return { kind: "error", message: COPY.errors.shareLinkTooBig };
    return { kind: "error", message: fill(COPY.errors.shareFailed, { message: result.path }) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { kind: "error", message: fill(COPY.errors.shareFailed, { message }) };
  }
}

/** The complete file set a share fragment describes. */
export async function restoreShare(
  fragment: string,
): Promise<Readonly<Record<string, Uint8Array>> | undefined> {
  const decoded = await decodeShareFragment(fragment);
  if (!decoded.ok) return undefined;
  const files = decoded.files.filter((file) => !isMetaPath(file.path));
  return Object.fromEntries(files.map(({ path, bytes }) => [path, bytes]));
}
