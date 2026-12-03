// Sprockt's editor pane: a thin shell over `@shaulavo/workbench/editor`'s `<EditorWorkbench>`
// adding breadcrumbs, project search, command palette, context menus, LSP plugins, status bar
// coordinates, hotkeys, and unsaved-close confirmation.
import {
  createDerivedSubscribable,
  createSubscribable,
  isCoarsePointerViewport,
  originalDocumentPath,
  type Subscribable,
} from "@shaulavo/workbench/core";
import { useSubscribable, useViewportMode } from "@shaulavo/workbench";
import {
  EditorWorkbench,
  languageLabelForPath,
  type EditorRevealTarget,
  type EditorSessionAttachment,
} from "@shaulavo/workbench/editor";
import type { Editor } from "@singapore-editor/dom";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
import { observeEditor } from "../diagnostics/playwright-fixture";
import type { PaletteCommand } from "../search/commands";
import { ChevronIcon, FileIcon } from "../search/icons";
import { ProjectPalette } from "../search/ProjectPalette";
import { ProjectSearch } from "../search/ProjectSearch";
import { ContextMenu, type MenuItem } from "../ui/ContextMenu";
import { PROJECT_ROOT, projectRelative } from "../workspace/paths";
import { useWorkspace } from "../workspace/session";
import {
  COMMAND,
  SPROCKT_HOTKEY,
  STATUS_SLOT,
  type Commands,
  type EditorHotkeyScope,
  type StatusItems,
} from "../workspace/session/slots";
import {
  adjacentTab,
  tabsToClose,
  type SprocktEditor as SprocktEditorController,
  type TabCloseScope,
} from "./adapter";
import { EDITOR_COPY, fill } from "./copy";
import { mountEditorPlugins } from "./plugins";
import { UnsavedChangesDialog } from "./UnsavedChangesDialog";

const MONO =
  '"JetBrains Mono Variable", "JetBrains Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace';

const CURSOR_LINE_HIGHLIGHT = {
  gutterNumber: true,
  gutterBackground: ["fold-gutter"],
  rowBackground: true,
} as const;

const FOLD_ICONS = {
  expandedIcon: {
    kind: "svg" as const,
    viewBox: "0 0 16 16",
    path: "M3.2 5.6 8 10.4l4.8-4.8 1 1L8 12.4 2.2 6.6z",
  },
  collapsedIcon: {
    kind: "svg" as const,
    viewBox: "0 0 16 16",
    path: "M5.6 3.2 10.4 8l-4.8 4.8 1 1L12.4 8 6.6 2.2z",
  },
};

const reportSaveError = (error: unknown) => console.error("Saving failed", error);

function Crumbs(props: { readonly path: string | undefined }) {
  const segments = props.path?.split("/") ?? [];
  return (
    <nav className="editor-crumbs" aria-label={props.path} data-testid="editor-file">
      {segments.map((segment, index) => (
        <Fragment key={index}>
          {index > 0 ? <ChevronIcon /> : null}
          <span className={index === segments.length - 1 ? "is-current" : undefined}>{segment}</span>
        </Fragment>
      ))}
    </nav>
  );
}

function caretOf(attachment: EditorSessionAttachment, editor: Editor) {
  const head = editor.getSelections()[0]?.headOffset ?? 0;
  const snapshot = attachment.session.getTextSnapshot();
  const line = snapshot.lineAt(head);
  return {
    path: attachment.documentId ?? "",
    line: line + 1,
    column: head - snapshot.lineStart(line) + 1,
  };
}

function updateStatusBar(
  status: StatusItems,
  attachment: EditorSessionAttachment | undefined,
  editor: Editor | null,
): void {
  const position = attachment && editor ? caretOf(attachment, editor) : undefined;
  status.set(
    STATUS_SLOT.cursor,
    position ? { text: fill(EDITOR_COPY.cursorPosition, position), side: "end", order: 10 } : undefined,
  );
  const path = attachment?.documentId ?? undefined;
  status.set(
    STATUS_SLOT.language,
    path ? { text: languageLabelForPath(originalDocumentPath(path)), side: "end", order: 11 } : undefined,
  );
}

function openProjectFile(
  controller: SprocktEditorController,
  path: string,
  position?: { readonly line: number; readonly column: number },
): boolean {
  const relative = projectRelative(path);
  if (!relative) return false;
  controller.open(relative, position ? { line: position.line, column: position.column } : { focus: true });
  return true;
}

function buildEditorMenuItems(editor: Editor, writable: boolean): MenuItem[] {
  const runClipboard = (command: "cut" | "copy" | "paste") => {
    editor.dispatchCommand(command);
    editor.focus();
  };
  const items: MenuItem[] = [];
  if (writable) {
    items.push({
      label: EDITOR_COPY.editorMenu.cut,
      testId: "editor-menu-cut",
      run: () => runClipboard("cut"),
    });
  }
  items.push({
    label: EDITOR_COPY.editorMenu.copy,
    testId: "editor-menu-copy",
    run: () => runClipboard("copy"),
  });
  if (writable) {
    items.push({
      label: EDITOR_COPY.editorMenu.paste,
      testId: "editor-menu-paste",
      run: () => runClipboard("paste"),
    });
  }
  items.push(
    {
      label: EDITOR_COPY.editorMenu.selectAll,
      testId: "editor-menu-select-all",
      run: () => {
        editor.dispatchCommand("selectAll");
        editor.focus();
      },
    },
    {
      label: EDITOR_COPY.editorMenu.find,
      testId: "editor-menu-find",
      run: () => void editor.openFind(),
    },
    {
      label: EDITOR_COPY.editorMenu.goToDefinition,
      testId: "editor-menu-definition",
      run: () => {
        editor.dispatchCommand("editor.action.goToDefinition");
        editor.focus();
      },
    },
  );
  return items;
}

function buildTabMenuItems(
  controller: SprocktEditorController,
  path: string,
  closeScope: (scope: TabCloseScope, target: string) => void,
): MenuItem[] {
  const list = controller.tabs.getSnapshot();
  const index = list.findIndex((candidate) => candidate.path === path);
  const items: MenuItem[] = [
    {
      label: EDITOR_COPY.tabMenu.close,
      testId: "tab-menu-close",
      run: () => closeScope("self", path),
    },
  ];
  if (list.length > 1) {
    items.push({
      label: EDITOR_COPY.tabMenu.closeOthers,
      testId: "tab-menu-close-others",
      run: () => closeScope("others", path),
    });
  }
  if (index >= 0 && index < list.length - 1) {
    items.push({
      label: EDITOR_COPY.tabMenu.closeRight,
      testId: "tab-menu-close-right",
      run: () => closeScope("right", path),
    });
  }
  if (list.some((candidate) => !controller.hasUnsaved(candidate.path))) {
    items.push({
      label: EDITOR_COPY.tabMenu.closeSaved,
      testId: "tab-menu-close-saved",
      run: () => closeScope("saved", path),
    });
  }
  items.push(
    {
      label: EDITOR_COPY.tabMenu.closeAll,
      testId: "tab-menu-close-all",
      run: () => closeScope("all", path),
    },
    {
      label: EDITOR_COPY.tabMenu.copyPath,
      testId: "tab-menu-copy-path",
      run: () => void navigator.clipboard?.writeText(originalDocumentPath(path)).catch(() => {}),
    },
  );
  return items;
}

function useEditorShortcuts(
  controller: SprocktEditorController,
  hotkeys: EditorHotkeyScope,
  pane: RefObject<HTMLElement | null>,
  editorBody: RefObject<HTMLDivElement | null>,
  editor: RefObject<Editor | null>,
) {
  useEffect(() => {
    const save = () => void controller.save().catch(reportSaveError);
    const cycleTab = (delta: 1 | -1) => {
      const next = adjacentTab(controller.tabs.getSnapshot(), controller.active.getSnapshot(), delta);
      if (next) controller.open(next.path, { preview: next.preview, focus: true });
    };
    const closeActiveTab = () => {
      if (controller.pendingClose.getSnapshot() !== undefined) return;
      const active = controller.active.getSnapshot();
      if (active) controller.requestClose([active]);
    };
    const cleanups = [
      hotkeys.attachEditorPane(pane.current),
      hotkeys.attachEditorSurface(editorBody.current),
      hotkeys.onRoot(SPROCKT_HOTKEY.save, save),
      hotkeys.onRoot(SPROCKT_HOTKEY.quickOpen, () => controller.setQuickOpen(true)),
      hotkeys.onRoot(SPROCKT_HOTKEY.commandPalette, () => controller.setQuickOpen(true, ">")),
      hotkeys.onRoot(SPROCKT_HOTKEY.searchInFiles, () => controller.setSearchOpen(true)),
      hotkeys.onRoot(SPROCKT_HOTKEY.closeTab, closeActiveTab),
      hotkeys.onRoot(SPROCKT_HOTKEY.prevTab, () => cycleTab(-1)),
      hotkeys.onRoot(SPROCKT_HOTKEY.nextTab, () => cycleTab(1)),
      hotkeys.onEditorPane(SPROCKT_HOTKEY.find, () => {
        if (!editor.current) return false;
        void editor.current.openFind();
        return true;
      }),
    ];
    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  }, [controller, hotkeys, pane, editorBody, editor]);

  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (controller.dirtyPaths.getSnapshot().length === 0) return;
      void controller.pageHidden();
      event.preventDefault();
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [controller]);
}

function useAutosaveTriggers(controller: SprocktEditorController) {
  useEffect(() => {
    const flush = () => void controller.pageHidden();
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", flush);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", flush);
    };
  }, [controller]);
}

function buildSaveCommands(
  controller: SprocktEditorController,
  autosave: boolean,
  saveShortcut: string | undefined,
): readonly PaletteCommand[] {
  return [
    {
      id: COMMAND.save,
      label: EDITOR_COPY.save,
      shortcut: saveShortcut,
      run: () => void controller.save().catch(reportSaveError),
    },
    {
      id: COMMAND.saveAll,
      label: EDITOR_COPY.saveAll,
      run: () => void controller.saveAll().catch(reportSaveError),
    },
    {
      id: COMMAND.autosave,
      label: autosave ? EDITOR_COPY.autosaveOff : EDITOR_COPY.autosaveOn,
      run: () => controller.setAutosave(!controller.autosave.getSnapshot()),
    },
  ];
}

function buildPaletteCommands(
  controller: SprocktEditorController,
  registry: Commands,
  saveShortcut: string | undefined,
): readonly PaletteCommand[] {
  const saveCommands = buildSaveCommands(controller, controller.autosave.getSnapshot(), saveShortcut);
  const registered = registry
    .all()
    .filter(
      (cmd) =>
        cmd.id !== COMMAND.quickOpen &&
        cmd.id !== COMMAND.save &&
        cmd.id !== COMMAND.saveAll &&
        cmd.id !== COMMAND.autosave,
    )
    .map((cmd): PaletteCommand => ({
      id: cmd.id,
      label: cmd.label,
      shortcut: cmd.shortcut,
      run: cmd.run,
    }));
  return saveCommands.concat(registered);
}

function registerSaveCommands(
  controller: SprocktEditorController,
  registry: Commands,
  saveAllBadge: Subscribable<number>,
  saveShortcut: string | undefined,
): (() => void)[] {
  const list = buildSaveCommands(controller, controller.autosave.getSnapshot(), saveShortcut);
  return list.map((command) => {
    const icon = command.id === COMMAND.autosave ? "auto" : "save";
    const badge = command.id === COMMAND.saveAll ? saveAllBadge : undefined;
    return registry.register(command.id, { ...command, icon, badge });
  });
}

function useSaveCommands(
  controller: SprocktEditorController,
  registry: Commands,
  saveShortcut: string | undefined,
): Subscribable<readonly PaletteCommand[]> {
  const commands = useMemo(
    () =>
      createSubscribable<readonly PaletteCommand[]>(buildPaletteCommands(controller, registry, saveShortcut)),
    [controller, registry, saveShortcut],
  );

  useEffect(() => {
    const syncPalette = () => commands.set(buildPaletteCommands(controller, registry, saveShortcut));
    const saveAllBadge = createSubscribable(
      controller.autosave.getSnapshot() ? 0 : controller.dirtyPaths.getSnapshot().length,
    );
    const syncBadge = () =>
      saveAllBadge.set(controller.autosave.getSnapshot() ? 0 : controller.dirtyPaths.getSnapshot().length);

    let unregisters: (() => void)[] = [];
    const registerAll = () => {
      for (const unregister of unregisters) unregister();
      unregisters = registerSaveCommands(controller, registry, saveAllBadge, saveShortcut);
    };

    registerAll();
    syncPalette();
    const unsubAutosave = controller.autosave.subscribe(() => {
      syncBadge();
      registerAll();
      syncPalette();
    });
    const unsubDirty = controller.dirtyPaths.subscribe(syncBadge);
    const unsubRegistry = registry.list.subscribe(syncPalette);
    return () => {
      unsubAutosave();
      unsubDirty();
      unsubRegistry();
      for (const unregister of unregisters) unregister();
    };
  }, [controller, registry, commands, saveShortcut]);

  return commands;
}

export function SprocktEditor(props: {
  readonly editor: SprocktEditorController;
  readonly hotkeys: EditorHotkeyScope;
}) {
  const { editor: controller, hotkeys } = props;
  const workspace = useWorkspace();
  const narrow = useViewportMode() === "phone";
  const writable = useSubscribable(workspace.files.writable);
  const displayed = useSubscribable(controller.displayed);
  const reveal = useSubscribable(controller.reveal);
  const searchOpen = useSubscribable(controller.searchOpen);
  const pendingClose = useSubscribable(controller.pendingClose);
  const quickOpenSeed = useSubscribable(controller.quickOpenSeed);

  const pane = useRef<HTMLElement>(null);
  const editorBody = useRef<HTMLDivElement>(null);
  const tabStrip = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<Editor | null>(null);
  const attachmentRef = useRef<EditorSessionAttachment | undefined>(undefined);
  const unmountPlugins = useRef<() => void>(undefined);

  const [sgEditor, setSgEditor] = useState<Editor | null>(null);
  const [editorMenu, setEditorMenu] = useState<{ x: number; y: number }>();
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; path: string }>();

  useEditorShortcuts(controller, hotkeys, pane, editorBody, editorRef);
  useAutosaveTriggers(controller);
  const saveShortcut = hotkeys.adapter.formatHint(SPROCKT_HOTKEY.save);
  const commands = useSaveCommands(controller, workspace.commands, saveShortcut);
  const recent = useMemo(
    () => createDerivedSubscribable(controller.tabs, (list) => list.map((tab) => tab.path)),
    [controller.tabs],
  );

  // Layout effect so LSP cleanup runs before the controller disposes Singapore's editor.
  useLayoutEffect(() => {
    if (!sgEditor) return;
    const unmount = mountEditorPlugins(
      {
        runtime: workspace.runtime,
        projectRoot: PROJECT_ROOT,
        rootUri: `file://${PROJECT_ROOT}`,
        status: workspace.status,
        openFile: (path, position) => openProjectFile(controller, path, position),
      },
      sgEditor,
    );
    unmountPlugins.current = unmount;
    return () => {
      unmountPlugins.current = undefined;
      unmount();
    };
  }, [sgEditor, controller, workspace.runtime, workspace.status]);

  useEffect(() => {
    if (!writable) unmountPlugins.current?.();
  }, [sgEditor, writable]);

  useEffect(() => {
    return () => {
      workspace.status.set(STATUS_SLOT.cursor, undefined);
      workspace.status.set(STATUS_SLOT.language, undefined);
    };
  }, [workspace.status]);

  useEffect(() => {
    if (import.meta.env.MODE !== "e2e") return;
    return observeEditor({
      text: () => attachmentRef.current?.session.materializeFullText() ?? "",
      caret: () => {
        const current = attachmentRef.current;
        const instance = editorRef.current;
        return current && instance ? caretOf(current, instance) : undefined;
      },
    });
  }, []);

  const revealTarget = useMemo((): EditorRevealTarget | null => {
    if (!reveal || displayed !== reveal.path) return null;
    const autoFocus = !narrow && !isCoarsePointerViewport();
    return {
      line: reveal.line,
      column: reveal.column,
      focus: reveal.focus ?? autoFocus,
      seq: reveal.seq,
    };
  }, [displayed, narrow, reveal]);

  const handleEditorReady = useCallback((instance: Editor | null) => {
    editorRef.current = instance;
    setSgEditor(instance);
  }, []);

  const handleAttached = useCallback(
    (instance: Editor, attachment: EditorSessionAttachment) => {
      attachmentRef.current = attachment;
      updateStatusBar(workspace.status, attachment, instance);
      controller.setDisplayed(attachment.documentId ?? undefined);
    },
    [controller, workspace.status],
  );

  const handleDetached = useCallback(
    (instance: Editor) => {
      attachmentRef.current = undefined;
      updateStatusBar(workspace.status, undefined, instance);
      controller.setDisplayed(undefined);
    },
    [controller, workspace.status],
  );

  const handleChange = useCallback(
    (_state: unknown, instance: Editor) => {
      updateStatusBar(workspace.status, attachmentRef.current, instance);
    },
    [workspace.status],
  );

  const handleBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget;
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    void controller.flushAutosave();
  };

  function handleEditorContextMenu(event: ReactMouseEvent<HTMLDivElement>): void {
    if (!sgEditor || !attachmentRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    setEditorMenu({ x: event.clientX, y: event.clientY });
  }

  function handleEditorKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
    if (!sgEditor || !attachmentRef.current) return;
    event.preventDefault();
    const anchor = sgEditor.getInputElement().getBoundingClientRect();
    setEditorMenu({ x: anchor.left + 12, y: anchor.bottom + 4 });
  }

  function closeScope(scope: TabCloseScope, path: string): void {
    const targets = tabsToClose(controller.tabs.getSnapshot(), scope, path, (candidate) =>
      controller.hasUnsaved(candidate),
    );
    controller.requestClose(targets);
  }

  const displayedName = displayed === undefined ? undefined : originalDocumentPath(displayed);
  const autoFocusFromPalette = !narrow && !isCoarsePointerViewport();

  return (
    <section ref={pane} className="pane editor-pane" aria-label={EDITOR_COPY.editor}>
      <div className={searchOpen ? "editor-shell has-search" : "editor-shell"}>
        {searchOpen ? (
          <ProjectSearch
            files={workspace.files}
            focusRequest={controller.searchFocus}
            onOpen={(path, location) => {
              controller.open(path, { ...location, preview: true });
              if (narrow) controller.setSearchOpen(false);
            }}
            onClose={() => controller.setSearchOpen(false)}
          />
        ) : null}
        <EditorWorkbench
          className="editor-main"
          documents={controller.documents}
          groups={controller.groups}
          readOnly={!writable}
          tabBarLabel={EDITOR_COPY.openFiles}
          tabBarClassName="editor-tabs"
          tabBarTestId="editor-tabs"
          tabStripRef={tabStrip}
          renderTabIcon={(tab) => <FileIcon path={originalDocumentPath(tab.path ?? tab.id)} />}
          tabTestId={() => "editor-tab"}
          dirtyTestId={(tab) => (tab.id === displayed ? "editor-dirty" : undefined)}
          onReorderTab={(_gid, fromIndex, toIndex) => controller.move(fromIndex, toIndex)}
          onTabContextMenu={(tab, event) => {
            event.preventDefault();
            event.stopPropagation();
            setTabMenu({ x: event.clientX, y: event.clientY, path: tab.id });
          }}
          headerSlot={<Crumbs path={displayedName} />}
          bodyRef={editorBody}
          bodyClassName="editor-body"
          fontFamily={MONO}
          fontSize={13}
          lineHeight={20}
          gutterLeadingInset={8}
          scrollPastEnd
          wordWrap={narrow}
          wordWrapBreak="word"
          cursorLineHighlight={CURSOR_LINE_HIGHLIGHT}
          narrowViewport={narrow}
          foldIcons={FOLD_ICONS}
          includeMergeConflict={false}
          reveal={revealTarget}
          hostClassName="editor-host"
          hostTestId="editor"
          emptyState={
            <p className="editor-empty" data-testid="editor-empty">
              {EDITOR_COPY.noOpenEditor}
            </p>
          }
          onEditorReady={handleEditorReady}
          onAttached={handleAttached}
          onDetached={handleDetached}
          onChange={handleChange}
          onBlur={handleBlur}
          onContextMenu={handleEditorContextMenu}
          onKeyDown={handleEditorKeyDown}
        />
      </div>
      <ProjectPalette
        open={controller.quickOpen}
        files={workspace.files}
        recent={recent}
        initialQuery={quickOpenSeed}
        onOpen={(path, location) => controller.open(path, { ...location, focus: autoFocusFromPalette })}
        onClose={() => controller.setQuickOpen(false)}
        commands={commands}
      />
      {pendingClose && pendingClose.paths.length > 0 ? (
        <UnsavedChangesDialog
          paths={pendingClose.paths}
          saving={pendingClose.saving}
          error={pendingClose.error}
          onSave={() => void controller.resolvePendingClose("save").catch(reportSaveError)}
          onDiscard={() => void controller.resolvePendingClose("discard")}
          onCancel={() => void controller.resolvePendingClose("cancel")}
        />
      ) : null}
      {editorMenu && sgEditor ? (
        <ContextMenu
          key={`${editorMenu.x}:${editorMenu.y}`}
          x={editorMenu.x}
          y={editorMenu.y}
          label={EDITOR_COPY.editorMenu.label}
          items={buildEditorMenuItems(sgEditor, writable)}
          onClose={(escaped) => {
            setEditorMenu(undefined);
            if (escaped) sgEditor.focus();
          }}
        />
      ) : null}
      {tabMenu ? (
        <ContextMenu
          key={`${tabMenu.x}:${tabMenu.y}:${tabMenu.path}`}
          x={tabMenu.x}
          y={tabMenu.y}
          label={EDITOR_COPY.tabMenu.label}
          items={buildTabMenuItems(controller, tabMenu.path, closeScope)}
          onClose={(escaped) => {
            const path = tabMenu.path;
            setTabMenu(undefined);
            if (!escaped) return;
            tabStrip.current
              ?.querySelector<HTMLElement>(`[data-path="${CSS.escape(path)}"] [role="tab"]`)
              ?.focus();
          }}
        />
      ) : null}
    </section>
  );
}
