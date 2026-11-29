// Search strings, synced with copy/ui.json.
import type { ProjectSearchSummary } from "./project";

export const SEARCH_COPY = {
  search: "Search",
  quickOpen: "Open file by name",
  searchWorkspace: "Search across files",
  filesToInclude: "Files to include",
  filesToExclude: "Files to exclude",
  noFileResults: "No matching files",
  noSearchResults: "No matching text",
  closeSearch: "Close search",
  matchCase: "Match case",
  matchWholeWord: "Match whole word",
  useRegex: "Use regular expression",
  searching: "Searching",
  resultOneInOne: "1 result in 1 file",
  resultManyInOne: "{matches} results in 1 file",
  resultCount: "{matches} results in {files} files",
  zeroResults: "0 results",
  stoppedAtLimit: "Search stopped at {matches} results",
  skippedFiles: "Skipped files ({reasons})",
  tooLarge: "{files} too large",
  unknownSize: "{files} with unknown size",
  unreadable: "{files} unreadable",
  searchFailed: "Search failed: {message}",
} as const;

export function fill(template: string, values: Readonly<Record<string, string | number>>): string {
  return template.replace(/\{(\w+)\}/g, (whole, key: string) => String(values[key] ?? whole));
}

function resultCount(matches: number, files: number): string {
  if (matches === 0) return SEARCH_COPY.noSearchResults;
  if (matches === 1) return SEARCH_COPY.resultOneInOne;
  if (files === 1) return fill(SEARCH_COPY.resultManyInOne, { matches });
  return fill(SEARCH_COPY.resultCount, { matches, files });
}

function partialSummary(status: Extract<ProjectSearchSummary, { kind: "partial" }>): string {
  const { skipped, matches, files } = status;
  const reasons: string[] = [];
  if (skipped.tooLarge) reasons.push(fill(SEARCH_COPY.tooLarge, { files: skipped.tooLarge }));
  if (skipped.unknownSize) reasons.push(fill(SEARCH_COPY.unknownSize, { files: skipped.unknownSize }));
  if (skipped.unreadable) reasons.push(fill(SEARCH_COPY.unreadable, { files: skipped.unreadable }));

  let count = matches === 0 ? SEARCH_COPY.zeroResults : resultCount(matches, files);
  if (status.matchLimitReached) count = fill(SEARCH_COPY.stoppedAtLimit, { matches });
  if (!reasons.length) return count;
  return `${count}. ${fill(SEARCH_COPY.skippedFiles, { reasons: reasons.join(", ") })}.`;
}

export function projectSearchSummaryText(status: ProjectSearchSummary): string {
  switch (status.kind) {
    case "done":
      return resultCount(status.matches, status.files);
    case "partial":
      return partialSummary(status);
    case "invalid":
      return status.message;
    case "failed":
      return fill(SEARCH_COPY.searchFailed, { message: status.message });
    case "aborted":
      return "";
  }
}
