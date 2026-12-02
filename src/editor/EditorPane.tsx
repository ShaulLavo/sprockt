// The editor slot of the workbench: tabs, the path of the open file, a conflict bar when the file
// changed under unsaved edits, the editor itself, project search beside it, and quick open.
import { createDerivedSubscribable, createSubscribable, type Subscribable } from "@shaulavo/workbench/core";
import { useSubscribable } from "@shaulavo/workbench";
import type { Editor } from "@singapore-editor/dom";
import { Fragment, useCallback, useEffect, useMemo, useRef, type RefObject } from "react";
import type { PaletteCommand } from "../search/commands";
import { ProjectPalette } from "../search/ProjectPalette";
import { COMMAND, SPROCKT_HOTKEY, type Commands, type EditorHotkeyScope } from "../workspace/session/slots";
import { ProjectSearch } from "../search/ProjectSearch";
import { AlertIcon, ChevronIcon } from "../search/icons";
import { useWorkspace } from "../workspace/session";
import { EDITOR_COPY } from "./copy";
import "./editor.css";
import { originalPath } from "./buffers";
import { EditorView } from "./EditorView";
import { shouldAutoFocusEditor } from "./focus-policy";
import type { EditorStore } from "./store";
import { adjacentTab } from "./tabs";
import { TabBar } from "./TabBar";
import { UnsavedChangesDialog } from "./UnsavedChangesDialog";

/** The path of the file on screen. */
function Crumbs(props: { path: string | undefined }) {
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

function ConflictBar(props: { store: EditorStore }) {
  const conflict = useSubscribable(props.store.conflict);
  if (!conflict) return null;
  const keepMine = () =>
    void props.store.keepMine().catch((error: unknown) => console.error("Saving failed", error));
  const takeTheirs = () =>
    void props.store.takeTheirs().catch((error: unknown) => console.error("Reloading failed", error));
  return (
    <div className="editor-conflict" role="alert" data-testid="editor-conflict">
      <AlertIcon />
      <span className="editor-conflict-text">{EDITOR_COPY.externalChangeConflict}</span>
      <button
        type="button"
        className="editor-conflict-action"
        data-testid="conflict-reload"
        onClick={takeTheirs}
      >
        {EDITOR_COPY.reloadFromDisk}
      </button>
      <button
        type="button"
        className="editor-conflict-action is-primary"
        data-testid="conflict-keep"
        onClick={keepMine}
      >
        {EDITOR_COPY.keepMine}
      </button>
    </div>
  );
}

const reportSaveError = (error: unknown) => console.error("Saving failed", error);

/** Workbench-wide shortcuts, live while the editor pane is mounted. */
function useEditorShortcuts(
  store: EditorStore,
  hotkeys: EditorHotkeyScope,
  pane: RefObject<HTMLElement | null>,
  editorBody: RefObject<HTMLDivElement | null>,
  editor: RefObject<Editor | undefined>,
) {
  useEffect(() => {
    const save = () => void store.save().catch(reportSaveError);
    const cycleTab = (delta: 1 | -1) => {
      const next = adjacentTab(store.tabs.getSnapshot(), store.active.getSnapshot(), delta);
      if (next) store.open(next.path, { preview: next.preview, focus: true });
    };
    const closeActiveTab = () => {
      if (store.pendingClose.getSnapshot() !== undefined) return;
      const active = store.active.getSnapshot();
      if (active) store.requestClose([active]);
    };
    const cleanups = [
      hotkeys.attachEditorPane(pane.current),
      hotkeys.attachEditorSurface(editorBody.current),
      hotkeys.onRoot(SPROCKT_HOTKEY.save, save),
      hotkeys.onRoot(SPROCKT_HOTKEY.quickOpen, () => store.setQuickOpen(true)),
      hotkeys.onRoot(SPROCKT_HOTKEY.commandPalette, () => store.setQuickOpen(true, ">")),
      hotkeys.onRoot(SPROCKT_HOTKEY.searchInFiles, () => store.setSearchOpen(true)),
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
  }, [store, hotkeys, pane, editorBody, editor]);

  // Closing or reloading the page with unsaved edits asks first; the text is kept and autosaved.
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (store.buffers.dirtyPaths.getSnapshot().length === 0) return;
      void store.pageHidden();
      event.preventDefault();
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [store]);
}

/**
 * A phone that switches apps hides the page and may never show it again. Unsaved text is left for
 * recovery at once (a save may have to wait for a lock the page never gets back), and autosave
 * does not wait for the idle pause.
 */
function useAutosaveTriggers(store: EditorStore) {
  useEffect(() => {
    const flush = () => void store.pageHidden();
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", flush);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", flush);
    };
  }, [store]);
}

function buildSaveCommands(
  store: EditorStore,
  autosave: boolean,
  saveShortcut: string | undefined,
): readonly PaletteCommand[] {
  return [
    {
      id: COMMAND.save,
      label: EDITOR_COPY.save,
      shortcut: saveShortcut,
      run: () => void store.save().catch(reportSaveError),
    },
    {
      id: COMMAND.saveAll,
      label: EDITOR_COPY.saveAll,
      run: () => void store.saveAll().catch(reportSaveError),
    },
    {
      id: COMMAND.autosave,
      label: autosave ? EDITOR_COPY.autosaveOff : EDITOR_COPY.autosaveOn,
      run: () => store.setAutosave(!store.autosave.getSnapshot()),
    },
  ];
}

function buildPaletteCommands(
  store: EditorStore,
  registry: Commands,
  saveShortcut: string | undefined,
): readonly PaletteCommand[] {
  const saveCommands = buildSaveCommands(store, store.autosave.getSnapshot(), saveShortcut);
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
  store: EditorStore,
  registry: Commands,
  saveAllBadge: Subscribable<number>,
  saveShortcut: string | undefined,
): (() => void)[] {
  const list = buildSaveCommands(store, store.autosave.getSnapshot(), saveShortcut);
  return list.map((command) => {
    const icon = command.id === COMMAND.autosave ? "auto" : "save";
    const badge = command.id === COMMAND.saveAll ? saveAllBadge : undefined;
    return registry.register(command.id, { ...command, icon, badge });
  });
}

/** Registers Save, Save all and Autosave in the workspace command registry while mounted. */
function useSaveCommands(
  store: EditorStore,
  registry: Commands,
  saveShortcut: string | undefined,
): Subscribable<readonly PaletteCommand[]> {
  const commands = useMemo(
    () => createSubscribable<readonly PaletteCommand[]>(buildPaletteCommands(store, registry, saveShortcut)),
    [store, registry, saveShortcut],
  );

  useEffect(() => {
    const syncPalette = () => commands.set(buildPaletteCommands(store, registry, saveShortcut));
    const saveAllBadge = createSubscribable(
      store.autosave.getSnapshot() ? 0 : store.buffers.dirtyPaths.getSnapshot().length,
    );
    const syncBadge = () =>
      saveAllBadge.set(store.autosave.getSnapshot() ? 0 : store.buffers.dirtyPaths.getSnapshot().length);

    let unregisters: (() => void)[] = [];
    const registerAll = () => {
      for (const unregister of unregisters) unregister();
      unregisters = registerSaveCommands(store, registry, saveAllBadge, saveShortcut);
    };

    registerAll();
    syncPalette();
    const unsubAutosave = store.autosave.subscribe(() => {
      syncBadge();
      registerAll();
      syncPalette();
    });
    const unsubDirty = store.buffers.dirtyPaths.subscribe(syncBadge);
    const unsubRegistry = registry.list.subscribe(syncPalette);
    return () => {
      unsubAutosave();
      unsubDirty();
      unsubRegistry();
      for (const unregister of unregisters) unregister();
    };
  }, [store, registry, commands, saveShortcut]);

  return commands;
}

export function EditorPane(props: { store: EditorStore; hotkeys: EditorHotkeyScope }) {
  const { store } = props;
  const workspace = useWorkspace();
  const pane = useRef<HTMLElement>(null);
  const editorBody = useRef<HTMLDivElement>(null);
  const editor = useRef<Editor>(undefined);
  useEditorShortcuts(store, props.hotkeys, pane, editorBody, editor);
  useAutosaveTriggers(store);
  const saveShortcut = props.hotkeys.adapter.formatHint(SPROCKT_HOTKEY.save);
  const commands = useSaveCommands(store, workspace.commands, saveShortcut);
  const recent = useMemo(
    () => createDerivedSubscribable(store.tabs, (list) => list.map((tab) => tab.path)),
    [store.tabs],
  );
  // A detached draft shows the path it came from.
  const displayed = useSubscribable(store.displayed);
  const displayedName = displayed === undefined ? undefined : originalPath(displayed);
  const searchOpen = useSubscribable(store.searchOpen);
  const pendingClose = useSubscribable(store.pendingClose);
  const quickOpenSeed = useSubscribable(store.quickOpenSeed);
  const onEditor = useCallback((instance: Editor) => {
    editor.current = instance;
  }, []);

  const open = (path: string, location: { line?: number; column?: number }) =>
    store.open(path, { ...location, focus: shouldAutoFocusEditor() });

  return (
    <section ref={pane} className="pane editor-pane" aria-label={EDITOR_COPY.editor}>
      <div className={searchOpen ? "editor-shell has-search" : "editor-shell"}>
        {searchOpen ? (
          <ProjectSearch
            files={workspace.files}
            focusRequest={store.searchFocus}
            onOpen={(path, location) => {
              store.open(path, { ...location, preview: true });
              // On a phone the panel covers the editor: get out of the way of the file just opened.
              if (matchMedia("(max-width: 768px)").matches) store.setSearchOpen(false);
            }}
            onClose={() => store.setSearchOpen(false)}
          />
        ) : null}
        <div className="editor-main">
          <TabBar store={store} />
          <Crumbs path={displayedName} />
          <ConflictBar store={store} />
          <div ref={editorBody} className="editor-body">
            <EditorView store={store} onEditor={onEditor} />
          </div>
        </div>
      </div>
      <ProjectPalette
        open={store.quickOpen}
        files={workspace.files}
        recent={recent}
        initialQuery={quickOpenSeed}
        onOpen={open}
        onClose={() => store.setQuickOpen(false)}
        commands={commands}
      />
      {pendingClose && pendingClose.paths.length > 0 ? (
        <UnsavedChangesDialog
          paths={pendingClose.paths}
          saving={pendingClose.saving}
          error={pendingClose.error}
          onSave={() => void store.resolvePendingClose("save").catch(reportSaveError)}
          onDiscard={() => void store.resolvePendingClose("discard")}
          onCancel={() => void store.resolvePendingClose("cancel")}
        />
      ) : null}
    </section>
  );
}
