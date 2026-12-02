// Cmd/Ctrl+P & Cmd/Ctrl+Shift+P: fuzzy file finder and command palette backed by
// `@shaulavo/workbench`'s `CommandPalette` (controlled query + caller-ranked items).
import { useEffect, useMemo, useRef, useState } from "react";
import { createSubscribable, type Subscribable } from "@shaulavo/workbench/core";
import { CommandPalette, useSubscribable, type CommandPaletteItem } from "@shaulavo/workbench";
import type { FileService } from "../files/service";
import { SEARCH_COPY } from "./copy";
import { commandsOnly, matchCommands, type PaletteCommand } from "./commands";
import { rankPaths, splitLocation, type FuzzyMatch } from "./fuzzy";
import { CommandIcon, FileIcon } from "./icons";
import { createQuickOpenSession, runQuickOpenListing, type QuickOpenSession } from "./quick-open-state";

const LIMIT = 50;
const NO_COMMANDS_SUBSCRIBABLE: Subscribable<readonly PaletteCommand[]> = createSubscribable([]);
const NO_PATHS: readonly string[] = [];

export interface ProjectPaletteProps {
  readonly open: Subscribable<boolean>;
  readonly files: Pick<FileService, "list" | "pathRevision">;
  /** Open tabs, offered first while the query is empty. */
  readonly recent: Subscribable<readonly string[]>;
  readonly onOpen: (path: string, location: { line?: number; column?: number }) => void;
  readonly onClose: () => void;
  /** Commands it finds too (commands.ts says when). */
  readonly commands?: Subscribable<readonly PaletteCommand[]>;
  /** Initial text placed in the field when opening (for example `>` for commands-only mode). */
  readonly initialQuery?: string;
}

type RankedEntry =
  | { readonly kind: "command"; readonly command: PaletteCommand }
  | { readonly kind: "file"; readonly match: FuzzyMatch };

function emptyQueryResults(paths: readonly string[], recent: readonly string[]): FuzzyMatch[] {
  const known = new Set(paths);
  const first = recent.filter((path) => known.has(path));
  const firstSet = new Set(first);
  const rest = rankPaths("", paths, LIMIT).filter((match) => !firstSet.has(match.path));
  return first
    .map((path): FuzzyMatch => ({ path, score: 0, positions: [] }))
    .concat(rest)
    .slice(0, LIMIT);
}

function rankFiles(query: string, paths: readonly string[], recent: readonly string[]): FuzzyMatch[] {
  if (commandsOnly(query)) return [];
  const text = splitLocation(query).text;
  return text ? rankPaths(text, paths, LIMIT) : emptyQueryResults(paths, recent);
}

function rankEntries(
  query: string,
  paths: readonly string[],
  recent: readonly string[],
  commands: readonly PaletteCommand[],
): readonly RankedEntry[] {
  // Commands it finds come first: a phone reaches Save by typing "sav".
  const found: RankedEntry[] = matchCommands(query, commands).map((command) => ({
    kind: "command",
    command,
  }));
  return found.concat(rankFiles(query, paths, recent).map((match): RankedEntry => ({ kind: "file", match })));
}

function toPaletteItem(
  entry: RankedEntry,
  location: { readonly line?: number; readonly column?: number },
  onOpen: ProjectPaletteProps["onOpen"],
): CommandPaletteItem {
  if (entry.kind === "command") {
    return {
      id: `command:${entry.command.id}`,
      label: entry.command.label,
      hint: entry.command.shortcut,
      icon: <CommandIcon />,
      onSelect: () => entry.command.run(),
    };
  }
  const path = entry.match.path;
  const slash = path.lastIndexOf("/");
  const name = path.slice(slash + 1);
  const dir = slash > 0 ? path.slice(0, slash) : undefined;
  return {
    id: `file:${path}`,
    label: name,
    detail: dir,
    icon: <FileIcon path={path} />,
    onSelect: () => onOpen(path, { line: location.line, column: location.column }),
  };
}

export function ProjectPalette(props: ProjectPaletteProps) {
  const open = useSubscribable(props.open);
  const revision = useSubscribable(props.files.pathRevision);
  const recent = useSubscribable(props.recent);
  const commands = useSubscribable(props.commands ?? NO_COMMANDS_SUBSCRIBABLE);

  const [wasOpen, setWasOpen] = useState(open);
  const [query, setQuery] = useState(props.initialQuery ?? "");
  const [paths, setPaths] = useState<readonly string[]>(NO_PATHS);
  const [submitLanded, setSubmitLanded] = useState(0);
  const sessionRef = useRef<QuickOpenSession | undefined>(undefined);

  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) {
      setQuery(props.initialQuery ?? "");
      setPaths(NO_PATHS);
    }
  }

  const location = splitLocation(query);
  const entries = useMemo(
    () => (open ? rankEntries(query, paths, recent, commands) : []),
    [open, query, paths, recent, commands],
  );
  const items = useMemo(
    () => entries.map((entry) => toPaletteItem(entry, location, props.onOpen)),
    [entries, location, props.onOpen],
  );

  useEffect(() => {
    if (!open) return;
    const session = createQuickOpenSession();
    sessionRef.current = session;
    return () => {
      session.close();
      if (sessionRef.current === session) sessionRef.current = undefined;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const session = sessionRef.current;
    if (!session) return;
    return runQuickOpenListing(
      session,
      (options) => props.files.list(options),
      (list, shouldSubmit) => {
        setPaths(list);
        if (shouldSubmit) setSubmitLanded((count) => count + 1);
      },
    );
  }, [open, props.files, revision]);

  useEffect(() => {
    if (!open || !props.initialQuery) return;
    queueMicrotask(() => {
      const input = document.querySelector<HTMLInputElement>('[data-testid="wb-command-palette-input"]');
      if (input) input.setSelectionRange(input.value.length, input.value.length);
    });
  }, [open, props.initialQuery]);

  // If Enter is pressed before the first file listing arrives, defer submission until paths land.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.key !== "Enter" || items.length > 0) return;
      const target = event.target;
      if (!(target instanceof HTMLInputElement)) return;
      if (target.dataset.testid !== "wb-command-palette-input") return;
      const session = sessionRef.current;
      if (session?.submit(commandsOnly(query)) === "wait") event.preventDefault();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open, items.length, query]);

  useEffect(() => {
    if (submitLanded === 0 || !open) return;
    const first = items[0];
    if (!first) return;
    props.onClose();
    first.onSelect();
  }, [submitLanded]);

  return (
    <CommandPalette
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) props.onClose();
      }}
      query={query}
      onQueryChange={(next) => {
        sessionRef.current?.cancelPending();
        setQuery(next);
      }}
      filterItems={false}
      items={items}
      placeholder={SEARCH_COPY.quickOpen}
      emptyLabel={SEARCH_COPY.noFileResults}
      title={SEARCH_COPY.quickOpen}
    />
  );
}
