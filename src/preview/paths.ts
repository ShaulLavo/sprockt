// Preview URL path constants and normalization.

/** Legacy mounted preview prefix, retained for one release so `retire.ts` can unregister stale workers. */
export const PREVIEW_PREFIX = "/__preview";
export const SERVICE_WORKER_PATH = "/preview-sw.js";

/**
 * The page on the IDE's origin that shows an isolated preview in a tab of its own
 * (frame-page.ts), and its one script. A tab opened on a preview origin itself is refused: it
 * cannot reach the IDE tab in every browser.
 */
export const FRAME_PAGE_PATH = "/preview-frame";
export const FRAME_PAGE_SCRIPT_PATH = "/preview-frame.js";

/** A stand-in for the dev server's own origin, to resolve its paths the way a browser would. */
const GUEST_ORIGIN = "http://guest.invalid";

const pathOf = (url: URL) => `${url.pathname}${url.search}${url.hash}`;

/**
 * Normalizes what a person types in the URL bar into a path the dev server understands. The
 * path is resolved against the server's own root first, the way a browser resolves it, so `..`
 * segments (written out, percent-encoded or with backslashes) stop at that root.
 */
export function normalizePreviewPath(input: string): string {
  // Leading slashes are dropped so that `//host/path` stays a path and does not name a host.
  const rooted = `/${input.trim().replace(/^[/\\]+/, "")}`;
  const url = URL.parse(rooted, GUEST_ORIGIN);
  return url?.origin === GUEST_ORIGIN ? pathOf(url) : "/";
}
