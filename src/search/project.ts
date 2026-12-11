// Project-wide search over FileService. Files are read and matched a batch at a time and results
// stream out per file in path order, so the panel fills while it runs, memory stays bounded by
// one batch, and a new query aborts the old one. Matching goes through a `FileMatcher`: the panel
// runs it in a worker it can terminate, so a regular expression that backtracks for ever never
// freezes the page. node_modules and .git never enter: FileService.list skips them.
import type { FileService } from "../files/service";
import { compileGlobs } from "./glob";
import { compileQuery, type LineMatch, type SearchQuery } from "./text";

export interface FileMatches {
  readonly path: string;
  readonly matches: readonly LineMatch[];
}

/** Finds up to `limit` matches in one file's bytes; none for a binary file. Rejects when aborted. */
export type FileMatcher = (bytes: Uint8Array, query: SearchQuery, limit: number) => Promise<LineMatch[]>;

export interface ProjectSearchRequest {
  readonly query: SearchQuery;
  /** Comma-separated globs; empty means every file. */
  readonly include: string;
  readonly exclude: string;
  readonly signal: AbortSignal;
  readonly onFile: (result: FileMatches) => void;
  readonly match: FileMatcher;
}

type SkipReason = "tooLarge" | "unknownSize" | "unreadable";
type SearchTotals = { readonly files: number; readonly matches: number };

export type ProjectSearchSummary =
  | ({ readonly kind: "done" } & SearchTotals)
  | ({
      readonly kind: "partial";
      readonly skipped: Readonly<Record<SkipReason, number>>;
      readonly matchLimitReached: boolean;
    } & SearchTotals)
  | { readonly kind: "invalid"; readonly message: string }
  /** Listing or matching failed. The results already delivered stay. */
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "aborted" };

type FileOutcome =
  | ({ readonly kind: "searched" } & FileMatches)
  | { readonly kind: "skipped"; readonly reason: SkipReason }
  | { readonly kind: "aborted" };

/** Results stop here: past this the panel is not useful and the page only gets slower. */
export const MAX_MATCHES = 5000;
/** Files read and matched at once. Also the most files whose results are held before delivery. */
export const BATCH_SIZE = 16;
/** Bigger files are almost always generated or minified. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;

type Files = Pick<FileService, "list" | "readBytes" | "size">;

export async function searchProject(
  files: Files,
  request: ProjectSearchRequest,
): Promise<ProjectSearchSummary> {
  if (request.signal.aborted) return { kind: "aborted" };
  const compiled = compileQuery(request.query);
  if (typeof compiled === "string") return { kind: "invalid", message: compiled };
  const include = compileGlobs(request.include);
  const exclude = compileGlobs(request.exclude);
  const skipped = { tooLarge: 0, unknownSize: 0, unreadable: 0 };
  let total = 0;
  let filesWithMatches = 0;
  let matchLimitReached = false;

  async function searchOne(path: string, limit: number): Promise<FileOutcome> {
    const size = await files.size(path).catch(() => undefined);
    if (request.signal.aborted) return { kind: "aborted" };
    if (size === undefined) return { kind: "skipped", reason: "unknownSize" };
    if (size > MAX_FILE_BYTES) return { kind: "skipped", reason: "tooLarge" };
    const bytes = await files.readBytes(path).catch(() => undefined);
    if (request.signal.aborted) return { kind: "aborted" };
    if (!bytes) return { kind: "skipped", reason: "unreadable" };
    // A file can grow between the size lookup and the read.
    if (bytes.length > MAX_FILE_BYTES) return { kind: "skipped", reason: "tooLarge" };
    const matches = await request.match(bytes, request.query, limit);
    return { kind: "searched", path, matches };
  }

  function deliver(results: readonly FileOutcome[]): void {
    for (const result of results) {
      if (request.signal.aborted) return;
      if (result.kind === "skipped") skipped[result.reason] += 1;
      if (result.kind !== "searched" || result.matches.length === 0) continue;
      const remaining = MAX_MATCHES - total;
      matchLimitReached ||= result.matches.length > remaining;
      if (remaining === 0) continue;
      const matches =
        result.matches.length <= remaining ? result.matches : result.matches.slice(0, remaining);
      total += matches.length;
      filesWithMatches += 1;
      request.onFile({ path: result.path, matches });
    }
  }

  async function runBatches(): Promise<void> {
    const listed = await files.list({ signal: request.signal });
    if (request.signal.aborted) return;
    const paths = listed.filter((path) => (!include || include(path)) && !exclude?.(path)).toSorted();
    for (let start = 0; start < paths.length && total < MAX_MATCHES; start += BATCH_SIZE) {
      const batch = paths.slice(start, start + BATCH_SIZE);
      // One extra match distinguishes a full result from a cut-off result in the final batch.
      const limit = MAX_MATCHES - total + 1;
      // Batches run one after another so that results are held for one batch at most.
      // oxlint-disable-next-line no-await-in-loop
      const results = await Promise.all(batch.map((path) => searchOne(path, limit)));
      deliver(results);
      if (request.signal.aborted) return;
      matchLimitReached ||= total === MAX_MATCHES && start + batch.length < paths.length;
    }
  }

  try {
    await runBatches();
  } catch (error) {
    if (request.signal.aborted) return { kind: "aborted" };
    return { kind: "failed", message: error instanceof Error ? error.message : String(error) };
  }
  if (request.signal.aborted) return { kind: "aborted" };
  const totals = { files: filesWithMatches, matches: total };
  if (matchLimitReached || skipped.tooLarge || skipped.unknownSize || skipped.unreadable) {
    return { kind: "partial", ...totals, skipped, matchLimitReached };
  }
  return { kind: "done", ...totals };
}
