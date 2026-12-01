// Cmd/Ctrl+Shift+F: workspace search backed by `@shaulavo/workbench`'s `SearchPanel`
// (file filters, collapsible per-file grouping, summary) fed from Sprockt's Web Worker matcher.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { Subscribable } from "@shaulavo/workbench/core";
import {
  SearchPanel as WorkbenchSearchPanel,
  useSubscribable,
  type SearchMatch,
  type SearchQueryOptions,
} from "@shaulavo/workbench";
import type { FileService } from "../files/service";
import { projectSearchSummaryText, SEARCH_COPY } from "./copy";
import { CloseIcon } from "./icons";
import { searchProject, type FileMatches, type ProjectSearchSummary } from "./project";
import { createWorkerMatcher, type WorkerMatcher } from "./worker-matcher";

const DEBOUNCE_MS = 200;

type Status = ProjectSearchSummary | { readonly kind: "idle" } | { readonly kind: "running" };

export interface ProjectSearchProps {
  readonly files: Pick<FileService, "list" | "readBytes" | "size">;
  readonly onOpen: (path: string, location: { line: number; column: number }) => void;
  readonly onClose: () => void;
  /** Each change focuses the query field. */
  readonly focusRequest: Subscribable<number>;
}

const DEFAULT_OPTIONS: SearchQueryOptions = {
  caseSensitive: false,
  wholeWord: false,
  regex: false,
  includePattern: "",
  excludePattern: "",
};

function summaryText(status: Status): string {
  if (status.kind === "running") return SEARCH_COPY.searching;
  if (status.kind === "idle") return "";
  return projectSearchSummaryText(status);
}

function flattenMatches(results: readonly FileMatches[]): readonly SearchMatch[] {
  const out: SearchMatch[] = [];
  for (const file of results) {
    for (let index = 0; index < file.matches.length; index += 1) {
      const match = file.matches[index];
      if (!match) continue;
      // Leading indentation is noise in a result list; trim it and keep the match position right.
      const indent = Math.min(match.preview.length - match.preview.trimStart().length, match.previewStart);
      out.push({
        id: `${file.path}:${match.line}:${match.column}:${index}`,
        path: file.path,
        line: match.line,
        column: match.column,
        preview: match.preview.slice(indent),
        matchStart: match.previewStart - indent,
        matchLength: match.length,
      });
    }
  }
  return out;
}

async function finishSearch(
  lifetime: AbortController,
  search: Promise<ProjectSearchSummary>,
  flush: () => void,
  matcher: WorkerMatcher,
  setStatus: (status: Status) => void,
): Promise<void> {
  const summary = await search
    .catch((error: unknown): ProjectSearchSummary => ({ kind: "failed", message: String(error) }))
    .finally(() => matcher.dispose());
  if (lifetime.signal.aborted) return;
  flush();
  setStatus(summary);
}

export function ProjectSearch(props: ProjectSearchProps) {
  const [query, setQuery] = useState("");
  const [options, setOptions] = useState<SearchQueryOptions>(DEFAULT_OPTIONS);
  const [results, setResults] = useState<readonly FileMatches[]>([]);
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const focusRequest = useSubscribable(props.focusRequest);
  const hostRef = useRef<HTMLDivElement>(null);
  const running = useRef<AbortController>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const matches = useMemo(() => flattenMatches(results), [results]);

  function run(): void {
    clearTimeout(timer.current);
    running.current?.abort();
    setResults([]);
    if (!query) {
      running.current = undefined;
      setStatus({ kind: "idle" });
      return;
    }
    const lifetime = new AbortController();
    running.current = lifetime;
    setStatus({ kind: "running" });
    let batch: FileMatches[] = [];
    const flush = () => {
      if (lifetime.signal.aborted || batch.length === 0) return;
      const landed = batch;
      batch = [];
      setResults((current) => current.concat(landed));
    };
    const matcher = createWorkerMatcher(lifetime.signal);
    const request = {
      query: {
        text: query,
        caseSensitive: options.caseSensitive,
        wholeWord: options.wholeWord,
        regex: options.regex,
      },
      include: options.includePattern ?? "",
      exclude: options.excludePattern ?? "",
      signal: lifetime.signal,
      match: matcher.match,
      onFile: (result: FileMatches) => {
        if (batch.length === 0) requestAnimationFrame(flush);
        batch.push(result);
      },
    };
    void finishSearch(lifetime, searchProject(props.files, request), flush, matcher, setStatus);
  }

  useEffect(() => {
    if (!query) {
      if (running.current) run();
      return;
    }
    const scheduled = setTimeout(run, DEBOUNCE_MS);
    timer.current = scheduled;
    return () => clearTimeout(scheduled);
  }, [props.files, query, options]);

  useEffect(() => {
    queueMicrotask(() => {
      const field = hostRef.current?.querySelector<HTMLInputElement>("[data-wb-filter-field] input");
      field?.select();
    });
  }, [focusRequest]);

  useEffect(() => () => running.current?.abort(), []);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
      run();
      return;
    }
    if (event.key === "Escape" && event.target instanceof HTMLInputElement) {
      props.onClose();
    }
  }

  const failed = status.kind === "invalid" || status.kind === "failed";
  const summary = summaryText(status);

  return (
    <div ref={hostRef} className="editor-search-host" data-testid="search-panel" onKeyDown={handleKeyDown}>
      <button
        type="button"
        className="editor-search-close"
        aria-label={SEARCH_COPY.closeSearch}
        title={SEARCH_COPY.closeSearch}
        onClick={() => props.onClose()}
      >
        <CloseIcon />
      </button>
      <WorkbenchSearchPanel
        query={query}
        onQueryChange={setQuery}
        options={options}
        onOptionsChange={setOptions}
        matches={matches}
        pending={status.kind === "running"}
        error={failed ? summary : undefined}
        summary={summary || undefined}
        placeholder={SEARCH_COPY.searchWorkspace}
        showFileFilters
        groupByFile
        onSelectMatch={(match) => props.onOpen(match.path, { line: match.line, column: match.column })}
      />
    </div>
  );
}
