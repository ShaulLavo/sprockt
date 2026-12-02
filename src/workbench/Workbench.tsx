// The IDE frame built over `@shaulavo/workbench`'s `WorkbenchShell` and responsive `DesktopSplitGrid`.
// Desktop: title bar, activity bar, Explorer | Editor | Preview over Terminal, and status bar.
// Phone: single-pane view with bottom WAI-ARIA tablist switcher keeping all four pane subtrees mounted.
import { memo, useCallback, useEffect, useState, type ReactNode } from "react";
import {
  createDerivedSubscribable,
  createSubscribable,
  isCoarsePointerViewport,
  type GlobalPaneGeometry,
  type Subscribable,
} from "@shaulavo/workbench/core";
import {
  DesktopSplitGrid,
  useSubscribable,
  useViewportMode,
  WorkbenchShell,
  type DesktopMobilePaneTab,
  type SplitterChangeMeta,
} from "@shaulavo/workbench";
import { installWorkspaceFixture } from "../diagnostics/playwright-fixture";
import { navigate } from "../routing/router";
import { createSprocktEditor, type SprocktEditor as SprocktEditorController } from "../editor/adapter";
import { SprocktEditor } from "../editor/SprocktEditor";
import { Explorer } from "../explorer/Explorer";
import { PreviewPane } from "../preview/pane/PreviewPane";
import { workspaceIsOpenElsewhere, type BootStage } from "../runtime/boot";
import { TAB_POLICY } from "../runtime/tab-policy";
import { ShareButton } from "../share/ShareButton";
import { TerminalPanel } from "../terminal/pane/TerminalPanel";
import { Icon } from "../ui/icons";
import { applyStoredTheme, colorScheme } from "../ui/theme";
import { workspaceTurnstile } from "../workspace/lifecycle";
import { openWorkspace, WorkspaceContext, type WorkspaceSession } from "../workspace/session";
import { COMMAND } from "../workspace/session/slots";
import { ActivityBar } from "./ActivityBar";
import { currentStepLabel } from "./boot-steps";
import { BootProgress } from "./BootProgress";
import { ui } from "./copy";
import { focusPane } from "./focus";
import { createSprocktHotkeys, SPROCKT_HOTKEY, type SprocktHotkeys } from "./hotkeys";
import {
  isOpen,
  resolveTerminalState,
  setOpen,
  setTerminalState,
  toggleTerminalCollapsed,
  type PhonePane,
  type Splitter,
  type TerminalState,
} from "./layout";
import { createLayoutStore, type LayoutStore } from "./layout-store";
import { trackPresence } from "./presence";
import { StatusBar } from "./StatusBar";
import { TitleBar } from "./TitleBar";
import "./workbench.css";

const isPhoneViewport = (): boolean =>
  typeof matchMedia === "function" && matchMedia("(max-width: 768px)").matches;

/** What the frame shares with the panes of an open workspace. */
interface FrameState {
  readonly layout: LayoutStore;
  readonly stage: Subscribable<BootStage>;
  readonly rootElement: Subscribable<HTMLElement | null>;
  readonly previewTerminalState: Subscribable<TerminalState | undefined>;
  setStage(stage: BootStage): void;
  setRootElement(element: HTMLElement | null): void;
  setPreviewTerminalState(state: TerminalState | undefined): void;
}

function createFrame(workspaceId: string): FrameState {
  applyStoredTheme();
  const stage = createSubscribable<BootStage>("storage");
  const rootElement = createSubscribable<HTMLElement | null>(null);
  const previewTerminalState = createSubscribable<TerminalState | undefined>(undefined);
  const layout = createLayoutStore(workspaceId);
  return {
    layout,
    stage,
    rootElement,
    previewTerminalState,
    setStage: (next) => stage.set(next),
    setRootElement: (next) => rootElement.set(next),
    setPreviewTerminalState: (next) => previewTerminalState.set(next),
  };
}

/** What one open workspace's panes own: created when they mount, disposed when they unmount. */
interface PaneScope {
  readonly editor: SprocktEditorController;
  readonly explorerStore: SprocktEditorController;
  readonly hotkeys: SprocktHotkeys;
  readonly tabs: Subscribable<number>;
  toggleTerminalCollapsed(): void;
  dispose(): void;
}

interface ReadyWorkspace {
  readonly session: WorkspaceSession;
  readonly panes: PaneScope;
}

function focusTerminalOrPane(session: WorkspaceSession, pane: PhonePane): void {
  if (pane === "terminal") {
    const focusedTerm = session.terminals.tabs.getSnapshot().focused;
    if (focusedTerm) {
      session.terminals.handle(focusedTerm)?.focus();
      return;
    }
  }
  focusPane(pane);
}

function createPanes(session: WorkspaceSession, frame: FrameState): PaneScope {
  const cleanups: (() => void)[] = [];
  const editor = createSprocktEditor(session);
  cleanups.push(() => editor.dispose());
  cleanups.push(
    session.terminals.onRevealRequest(() => {
      const current = frame.layout.layout.getSnapshot();
      if (!isPhoneViewport() && current.terminalState !== "open") {
        frame.layout.set(setTerminalState(current, "open"));
      }
    }),
  );
  const live = createDerivedSubscribable(frame.stage, (current) => current !== "moved");
  const presence = trackPresence(session.id, live);
  cleanups.push(() => presence.dispose());

  // On a phone, opening a file shows it: from the tree on every tap, even of the file already
  // open, and from anywhere else (quick open) when the open file changes.
  const showCode = () => {
    if (isPhoneViewport()) frame.layout.setActivePane("code");
  };
  const explorerStore: SprocktEditorController = {
    ...editor,
    open(path, options) {
      editor.open(path, options);
      showCode();
    },
  };
  const hotkeys = createSprocktHotkeys();
  cleanups.push(() => hotkeys.dispose());
  const syncRoot = () => hotkeys.attachRoot(frame.rootElement.getSnapshot());
  syncRoot();
  cleanups.push(frame.rootElement.subscribe(syncRoot));

  const showOrFocus = (pane: PhonePane) => {
    const current = frame.layout.layout.getSnapshot();
    if (isPhoneViewport()) {
      frame.layout.setActivePane(pane);
    } else if (pane === "files" && !current.explorerOpen) {
      frame.layout.set(setOpen(current, "explorer", true));
    } else if (pane === "preview" && !current.previewOpen) {
      frame.layout.set(setOpen(current, "preview", true));
    } else if (pane === "terminal" && current.terminalState !== "open") {
      frame.layout.set(setTerminalState(current, "open"));
    }
    queueMicrotask(() => focusTerminalOrPane(session, pane));
  };

  const togglePane = (splitter: Splitter, slot: PhonePane) => {
    if (isPhoneViewport()) {
      frame.layout.setActivePane(frame.layout.activePane.getSnapshot() === slot ? "code" : slot);
      return;
    }
    const current = frame.layout.layout.getSnapshot();
    const nextOpen = !isOpen(current, splitter);
    frame.layout.set(setOpen(current, splitter, nextOpen));
    queueMicrotask(() => focusTerminalOrPane(session, nextOpen ? slot : "code"));
  };

  cleanups.push(
    session.commands.register(COMMAND.quickOpen, {
      label: ui.search.quickOpen,
      shortcut: hotkeys.adapter.formatHint(SPROCKT_HOTKEY.quickOpen),
      run: () => {
        showCode();
        editor.setQuickOpen(true);
      },
    }),
    session.commands.register(COMMAND.toggleExplorer, {
      label: ui.workbench.toggleExplorer,
      shortcut: hotkeys.adapter.formatHint(SPROCKT_HOTKEY.toggleExplorer),
      icon: "sidebar-left",
      run: () => togglePane("explorer", "files"),
    }),
    session.commands.register(COMMAND.toggleTerminal, {
      label: ui.workbench.toggleTerminal,
      shortcut: hotkeys.adapter.formatHint(SPROCKT_HOTKEY.toggleTerminal),
      icon: "panel-bottom",
      run: () => togglePane("terminal", "terminal"),
    }),
    session.commands.register(COMMAND.togglePreview, {
      label: ui.workbench.togglePreview,
      icon: "sidebar-right",
      run: () => togglePane("preview", "preview"),
    }),
    session.commands.register(COMMAND.focusExplorer, {
      label: ui.workbench.focusExplorer,
      shortcut: hotkeys.adapter.formatHint(SPROCKT_HOTKEY.focusExplorer),
      icon: "files",
      run: () => showOrFocus("files"),
    }),
    session.commands.register(COMMAND.focusEditor, {
      label: ui.workbench.focusEditor,
      shortcut: hotkeys.adapter.formatHint(SPROCKT_HOTKEY.focusEditor),
      icon: "code",
      run: () => showOrFocus("code"),
    }),
    session.commands.register(COMMAND.focusTerminal, {
      label: ui.workbench.focusTerminal,
      shortcut: hotkeys.adapter.formatHint(SPROCKT_HOTKEY.focusTerminal),
      icon: "terminal",
      run: () => showOrFocus("terminal"),
    }),
    hotkeys.onRoot(SPROCKT_HOTKEY.toggleExplorer, () => togglePane("explorer", "files")),
    hotkeys.onRoot(SPROCKT_HOTKEY.toggleTerminal, () => togglePane("terminal", "terminal")),
    hotkeys.onRoot(SPROCKT_HOTKEY.focusExplorer, () => showOrFocus("files")),
    hotkeys.onRoot(SPROCKT_HOTKEY.focusEditor, () => showOrFocus("code")),
    hotkeys.onRoot(SPROCKT_HOTKEY.focusPreview, () => showOrFocus("preview")),
    hotkeys.onRoot(SPROCKT_HOTKEY.focusTerminal, () => showOrFocus("terminal")),
  );
  cleanups.push(
    editor.active.subscribe(() => {
      if (editor.active.getSnapshot()) showCode();
    }),
  );

  return {
    editor,
    explorerStore,
    hotkeys,
    tabs: presence.count,
    toggleTerminalCollapsed() {
      frame.layout.set(toggleTerminalCollapsed(frame.layout.layout.getSnapshot()));
    },
    dispose() {
      cleanups.reverse();
      for (const cleanup of cleanups) cleanup();
    },
  };
}

function PaneSlot(props: { name: PhonePane; surface: string; children: ReactNode }) {
  return (
    <div id={`wb-slot-${props.name}`} className={`wb-slot ${props.surface}`} data-slot={props.name}>
      {props.children}
    </div>
  );
}

function PanesBody(props: {
  frame: FrameState;
  panes: PaneScope;
  shellMode: "desktop" | "phone";
  keyboardOpen: boolean;
}) {
  const { frame, panes, shellMode, keyboardOpen } = props;
  const activePane = useSubscribable(frame.layout.activePane);
  const terminalState = useSubscribable(frame.layout.terminalState);
  const previewTerminalState = useSubscribable(frame.previewTerminalState);
  const dirty = useSubscribable(panes.editor.dirty);
  const phone = shellMode === "phone";
  const effectiveTerminalState = previewTerminalState ?? terminalState;

  const handlePreviewGeometry = useCallback(
    (pane: Splitter, next: GlobalPaneGeometry | undefined, meta?: SplitterChangeMeta) => {
      if (pane !== "terminal") return;
      if (!next) {
        frame.setPreviewTerminalState(undefined);
        return;
      }
      frame.setPreviewTerminalState(
        resolveTerminalState(frame.layout.terminalState.getSnapshot(), next.terminalOpen, pane, meta),
      );
    },
    [frame],
  );

  const handleCommitGeometry = useCallback(
    (pane: Splitter, next: GlobalPaneGeometry, meta: SplitterChangeMeta) => {
      if (pane === "terminal") frame.setPreviewTerminalState(undefined);
      frame.layout.commitPaneGeometry(pane, next, meta);
    },
    [frame],
  );

  const explorerNode = (
    <PaneSlot name="files" surface="wb-explorer">
      <Explorer store={panes.explorerStore} />
    </PaneSlot>
  );
  const editorNode = (
    <PaneSlot name="code" surface="wb-editor">
      <SprocktEditor editor={panes.editor} hotkeys={panes.hotkeys} />
    </PaneSlot>
  );
  const previewNode = (
    <PaneSlot name="preview" surface="wb-preview">
      <PreviewPane />
    </PaneSlot>
  );
  const terminalNode = (
    <PaneSlot name="terminal" surface="wb-terminal">
      <TerminalPanel
        scheme={colorScheme}
        hotkeys={panes.hotkeys.adapter}
        collapsed={effectiveTerminalState === "collapsed" && !phone}
        shown={phone ? activePane === "terminal" : effectiveTerminalState !== "hidden"}
        onToggleCollapsed={panes.toggleTerminalCollapsed}
        onOpenFile={(path, location) =>
          panes.explorerStore.open(path, {
            ...location,
            focus: !phone && !isCoarsePointerViewport(),
          })
        }
      />
    </PaneSlot>
  );

  const mobileTabs: readonly DesktopMobilePaneTab[] = [
    { id: "files", slot: "explorer", label: ui.panels.files, icon: <Icon name="files" /> },
    {
      id: "code",
      slot: "editor",
      label: ui.panels.code,
      icon: <Icon name="code" />,
      badge: dirty ? "•" : undefined,
    },
    { id: "preview", slot: "preview", label: ui.panels.preview, icon: <Icon name="globe" /> },
    { id: "terminal", slot: "terminal", label: ui.panels.terminal, icon: <Icon name="terminal" /> },
  ];

  return (
    <DesktopSplitGrid
      layout={frame.layout}
      mode={shellMode}
      mobileTabs={mobileTabs}
      keyboardOpen={keyboardOpen}
      switcherLabel={ui.workbench.panes}
      onPreviewGeometry={handlePreviewGeometry}
      onCommitGeometry={handleCommitGeometry}
      explorer={explorerNode}
      editor={editorNode}
      preview={previewNode}
      terminal={terminalNode}
    />
  );
}

/**
 * Owns one workspace from the start of its boot to the end of its teardown. The workbench gives a
 * take-over a new key so unmount closes the previous runtime before the replacement opens.
 */
const Opened = memo(function Opened(props: {
  id: string;
  takeOver: boolean;
  frame: FrameState;
  shellMode: "desktop" | "phone";
  keyboardOpen: boolean;
  onReady(ready: ReadyWorkspace | undefined): void;
}) {
  const { id, takeOver, frame, shellMode, keyboardOpen, onReady } = props;
  const [session, setSession] = useState<WorkspaceSession>();
  const [panes, setPanes] = useState<PaneScope>();
  const [failure, setFailure] = useState<string>();
  const stage = useSubscribable(frame.stage);

  useEffect(() => {
    if (!session) return;
    const next = createPanes(session, frame);
    setPanes(next);
    onReady({ session, panes: next });
    return () => {
      onReady(undefined);
      next.dispose();
      setPanes(undefined);
    };
  }, [session, frame, onReady]);

  useEffect(() => {
    const opening = workspaceTurnstile.open((signal) =>
      openWorkspace(id, frame.setStage, { takeOver, signal }),
    );
    let closed = false;
    let removeFixture: (() => void) | undefined;
    const started = (opened: WorkspaceSession): void => {
      if (closed) return;
      if (import.meta.env.MODE === "e2e") removeFixture = installWorkspaceFixture(opened);
      setSession(opened);
    };
    const failed = (error: unknown): void => {
      if (!closed) setFailure(error instanceof Error ? error.message : String(error));
    };
    opening.session.then(started, failed);
    return () => {
      closed = true;
      removeFixture?.();
      onReady(undefined);
      void opening.close();
    };
  }, [id, takeOver, frame, onReady]);

  if (failure !== undefined) return <BootProgress workspaceId={id} stage={stage} error={failure} />;
  if (!session || !panes) return <BootProgress workspaceId={id} stage={stage} />;
  return (
    <WorkspaceContext.Provider value={session}>
      <PanesBody frame={frame} panes={panes} shellMode={shellMode} keyboardOpen={keyboardOpen} />
    </WorkspaceContext.Provider>
  );
});

async function openElsewhere(id: string): Promise<boolean> {
  await workspaceTurnstile.idle();
  return workspaceIsOpenElsewhere(id).catch(() => false);
}

const WAIT_NOTICE_MS = 500;

function Notice(props: {
  text: string;
  testId: string;
  action: string;
  actionTestId?: string;
  onAction(): void;
}) {
  return (
    <div className="wb-notice" role="alert">
      <p data-testid={props.testId}>{props.text}</p>
      <button
        type="button"
        className="primary"
        data-testid={props.actionTestId}
        onClick={() => props.onAction()}
      >
        <Icon name="reload" />
        {props.action}
      </button>
    </div>
  );
}

const goHome = () => navigate({ kind: "landing" });

function WorkbenchBody(props: { id: string; frame: FrameState }) {
  const { id, frame } = props;
  const shellMode = useViewportMode();
  const stage = useSubscribable(frame.stage);
  const layout = useSubscribable(frame.layout.layout);
  const previewTerminalState = useSubscribable(frame.previewTerminalState);
  const activePane = useSubscribable(frame.layout.activePane);
  const [ready, setReady] = useState<ReadyWorkspace>();
  const [elsewhere, setElsewhere] = useState<boolean>();
  const [takeOver, setTakeOver] = useState(false);
  const [queued, setQueued] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);

  useEffect(() => void openElsewhere(id).then(setElsewhere), [id]);
  useEffect(() => {
    if (stage !== "waiting") return void setQueued(false);
    const timer = setTimeout(() => setQueued(true), WAIT_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [stage]);

  const handleKeyboardInsetChange = useCallback(
    (state: { readonly insetPx: number; readonly open: boolean }) => {
      setKeyboardOpen(shellMode === "phone" && state.open);
    },
    [shellMode],
  );

  const handleRootRef = useCallback(
    (element: HTMLElement | null) => {
      frame.setRootElement(element);
    },
    [frame],
  );

  const busy = TAB_POLICY !== "attach" && !takeOver && (elsewhere === true || queued);
  const starts = takeOver || elsewhere === false;
  const session = ready?.session;

  const overlays = (
    <>
      {busy ? (
        <Notice
          text={ui.tabs.busy}
          testId="workspace-busy"
          action={ui.tabs.openHere}
          actionTestId="take-over"
          onAction={() => setTakeOver(true)}
        />
      ) : null}
      {stage === "moved" ? (
        <Notice
          text={ui.tabs.moved}
          testId="moved-notice"
          action={ui.tabs.openHere}
          onAction={() => location.reload()}
        />
      ) : null}
    </>
  );

  return (
    <div ref={handleRootRef} className="sprockt-shell-root">
      <WorkbenchShell
        shell={shellMode}
        className="workbench"
        data-testid="workbench"
        data-sprockt-theme=""
        data-keyboard-open={shellMode === "phone" && keyboardOpen ? "true" : undefined}
        data-stage={stage}
        data-pane={activePane}
        data-explorer={layout.explorerOpen ? "open" : "closed"}
        data-preview={layout.previewOpen ? "open" : "closed"}
        data-terminal={previewTerminalState ?? layout.terminalState}
        enableToastHost={false}
        onKeyboardInsetChange={handleKeyboardInsetChange}
        titleBar={
          <TitleBar
            workspaceId={id}
            session={session}
            onHome={goHome}
            controls={session ? <ShareButton session={session} /> : null}
          />
        }
        activityBar={shellMode === "desktop" ? <ActivityBar layout={frame.layout} /> : null}
        statusBar={
          ready ? (
            <WorkspaceContext.Provider value={ready.session}>
              <StatusBar tabs={ready.panes.tabs} />
            </WorkspaceContext.Provider>
          ) : null
        }
        overlays={overlays}
      >
        {/* The boot stage for assistive technology and tests; the boot card shows it on screen. */}
        <span className="sr-only" role="status" data-testid="boot-stage">
          {stage === "moved" ? ui.tabs.movedShort : currentStepLabel(stage)}
        </span>
        {elsewhere === undefined ? <BootProgress workspaceId={id} stage="storage" /> : null}
        {starts ? (
          <Opened
            key={takeOver ? "take-over" : "open"}
            id={id}
            takeOver={takeOver}
            frame={frame}
            shellMode={shellMode}
            keyboardOpen={keyboardOpen}
            onReady={setReady}
          />
        ) : null}
      </WorkbenchShell>
    </div>
  );
}

export function Workbench(props: { id: string }) {
  const [frame, setFrame] = useState<FrameState>();
  useEffect(() => {
    const next = createFrame(props.id);
    setFrame(next);
    return () => setFrame(undefined);
  }, [props.id]);
  return frame ? <WorkbenchBody id={props.id} frame={frame} /> : null;
}
