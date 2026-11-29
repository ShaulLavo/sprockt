import { BLANK_DEFAULT_NAME, normalizeWorkspaceName, type WorkspaceMeta } from "./metadata";

const metaTextDecoder = new TextDecoder();

/** Reads a clean project name from a root `package.json` string or UTF-8 bytes. */
export function packageJsonName(raw: string | Uint8Array | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const text = typeof raw === "string" ? raw : metaTextDecoder.decode(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const name = (parsed as Record<string, unknown>).name;
  return typeof name === "string" ? normalizeWorkspaceName(name) : undefined;
}

/**
 * Derives a clean name when every uploaded item lives under a single top-level folder
 * (a folder picker pick or a dropped directory). Loose files return `undefined`.
 */
export function deriveUploadFolderName(
  items: readonly { readonly path: string; readonly hasData: boolean }[],
): string | undefined {
  if (items.length === 0) return undefined;
  let folder: string | undefined;
  let hasFolderEvidence = false;
  for (const item of items) {
    const slash = item.path.indexOf("/");
    const head = slash === -1 ? item.path : item.path.slice(0, slash);
    if (!head) return undefined;
    if (folder === undefined) folder = head;
    else if (folder !== head) return undefined;
    if (slash !== -1 || !item.hasData) hasFolderEvidence = true;
  }
  return hasFolderEvidence && folder ? normalizeWorkspaceName(folder) : undefined;
}

/** Safe `.zip` filename derived from a workspace display name. */
export function zipFilename(name: string): string {
  // Replacing control characters is intentional so downloaded filenames are safe across OSes.
  // oxlint-disable-next-line no-control-regex
  const cleaned = name.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, "-").replace(/^[.\s-]+|[.\s-]+$/g, "");
  return `${cleaned || BLANK_DEFAULT_NAME}.zip`;
}

/**
 * Whether `meta.name` is a Sprockt-assigned placeholder that may be replaced by a real project name.
 * Legacy workspaces without `defaultName` are never treated as placeholders, so pre-existing
 * explicit renames (even to `"workspace"` or `"Shared workspace"`) are always preserved.
 */
export function isPlaceholderWorkspaceName(meta: WorkspaceMeta): boolean {
  return meta.defaultName === true;
}

export function createWorkspaceMeta(input: {
  readonly name: string;
  readonly template: string;
  readonly defaultName?: boolean;
  readonly now?: Date;
  readonly state?: WorkspaceMeta["state"];
}): WorkspaceMeta {
  const timestamp = (input.now ?? new Date()).toISOString();
  const name = normalizeWorkspaceName(input.name) ?? BLANK_DEFAULT_NAME;
  return {
    name,
    template: input.template,
    created: timestamp,
    lastOpened: timestamp,
    ...(input.defaultName ? { defaultName: true } : {}),
    ...(input.state ? { state: input.state } : {}),
  };
}

/** Records an explicit rename while keeping the other fields from disk. */
export function updateWorkspaceMetaName(
  disk: WorkspaceMeta | undefined,
  name: string,
  now = new Date(),
): WorkspaceMeta {
  const { defaultName: _placeholder, ...rest } = disk ?? {};
  const timestamp = now.toISOString();
  return {
    ...rest,
    name,
    template: rest.template ?? "blank",
    created: rest.created ?? timestamp,
    lastOpened: rest.lastOpened ?? timestamp,
  };
}

/** Recovers a derived name using display hints for fields missing on disk. */
export function mergeDerivedWorkspaceName(
  disk: WorkspaceMeta | undefined,
  name: string,
  now: Date,
  hint: WorkspaceMeta | undefined,
): WorkspaceMeta {
  const { defaultName: _placeholder, ...rest } = disk ?? {};
  const lastOpened = now.toISOString();
  const source = rest.source ?? hint?.source;
  return {
    ...rest,
    name,
    template: rest.template ?? hint?.template ?? "blank",
    created: rest.created ?? hint?.created ?? lastOpened,
    lastOpened,
    ...(source ? { source } : {}),
  };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatRelativeTime(iso: string | undefined, now: Date = new Date()): string {
  if (!iso) return "";
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return "";
  const diffMs = Math.max(0, now.getTime() - time);
  const diffMinutes = Math.floor(diffMs / 60_000);
  if (diffMinutes < 1) return "Just now";
  if (diffMinutes < 60) return `${diffMinutes} m ago`;
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours} h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays === 1) return "Yesterday";
  if (diffDays < 7) return `${diffDays} d ago`;
  const date = new Date(time);
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}`;
}
