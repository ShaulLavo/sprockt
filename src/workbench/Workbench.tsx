// The IDE frame. Desktop: title bar, activity bar, Explorer | Editor | Preview over a Terminal,
// with drag handles between them, and a status bar. Phones and small tablets: one pane at a
// time, picked from a tab bar at the bottom. Each slice's pane mounts into its own slot here,
// and its service joins WorkspaceSession in workspace/session/index.ts.
//
// The frame's state (layout, window size, phone or not, the shown pane, the boot stage) lives in
// workbench Subscribable stores, read by components through `useSubscribable`.
import { memo, useCallback, useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { createDerivedSubscribable, createSubscribable, type Subscribable } from "@shaulavo/workbench/core";
import {
  FileIconSprite,
  useKeyboardInset,
  useLongPressContextMenu,
  useSubscribable,
  WorkbenchPortalProvider,
} from "@shaulavo/workbench";
import { installWorkspaceFixture } from "../diagnostics/playwright-fixture";
import { navigate } from "../routing/router";
import { EditorPane } from "../editor/EditorPane";
import { shouldAutoFocusEditor } from "../editor/focus-policy";
import { createEditorStore, type EditorStore } from "../editor/store";
import { Explorer } from "../explorer/Explorer";
import { PreviewPane } from "../preview/pane/PreviewPane";
import { workspaceIsOpenElsewhere, type BootStage } from "../runtime/boot";
import { TAB_POLICY } from "../runtime/tab-policy";
import { ShareButton } from "../share/ShareButton";
import { TerminalPanel } from "../terminal/pane/TerminalPanel";
import { Icon } from "../ui/icons";
import { workspaceTurnstile } from "../workspace/lifecycle";
import { openWorkspace, WorkspaceContext, type WorkspaceSession } from "../workspace/session";
import { ActivityBar } from "./ActivityBar";
import { currentStepLabel } from "./boot-steps";
import { BootProgress } from "./BootProgress";
import { ui } from "./copy";
import { focusPane } from "./focus";
import { createSprocktHotkeys, SPROCKT_HOTKEY, type SprocktHotkeys } from "./hotkeys";
import {
  fitLayout,
  isOpen,
  setOpen,
  setTerminalState,
  toggleTerminalCollapsed,
  ariaValue,
  type Fitted,
  type PaneLayout,
  type Room,
  type Space,
  type Splitter as SplitterName,
  type TerminalState,
} from "./layout";
import { createLayoutStore, type LayoutStore } from "./layout-store";
import { PaneSwitcher, type PhonePane } from "./PaneSwitcher";
import { trackPresence } from "./presence";
import { Splitter } from "./Splitter";
import { COMMAND } from "../workspace/session/slots";
import { StatusBar } from "./StatusBar";
import { applyStoredTheme, colorScheme } from "../ui/theme";
import { TitleBar } from "./TitleBar";
import "./workbench.css";

/** Matches the phone layout in workbench.css. */
const PHONE_QUERY = "(max-width: 768px)";

function createMediaQuery(query: string): { readonly matches: Subscribable<boolean>; dispose(): void } {
  const list = matchMedia(query);
  const matches = createSubscribable(list.matches);
  const update = (event: MediaQueryListEvent) => matches.set(event.matches);
  list.addEventListener("change", update);
  return {
    matches,
    dispose: () => list.removeEventListener("change", update),
  };
}

/**
 * The fixed parts of the desktop frame in CSS pixels, as workbench.css lays them out: the
 * activity bar and three hairline gaps across; the title bar, status bar and one gap down.
 */
const FRAME_WIDTH_PX = 46 + 3 * 1;
const FRAME_HEIGHT_PX = 42 + 24 + 1;

const paneSpace = (): Space => ({
  width: innerWidth - FRAME_WIDTH_PX,
  height: innerHeight - FRAME_HEIGHT_PX,
});

/** The space the panes share in the current window, updated as it resizes. */
function createPaneSpace(): { readonly space: Subscribable<Space>; dispose(): void } {
  const space = createSubscribable(paneSpace());
  const update = () => space.set(paneSpace());
  addEventListener("resize", update);
  return {
    space,
    dispose: () => removeEventListener("resize", update),
  };
}

function terminalRowSize(layout: PaneLayout, fitted: Fitted): string {
  if (layout.terminalState === "open") return `${fitted.terminal}px`;
  if (layout.terminalState === "collapsed") return "var(--tab-h)";
  return "0px";
}

/** The frame's grid sizes as CSS custom properties: the saved layout, fitted to the window. */
function frameStyle(layout: PaneLayout, fitted: Fitted): CSSProperties {
  return {
    "--explorer-col": `${fitted.explorer}px`,
    "--preview-col": `${fitted.preview}px`,
    "--terminal-row": terminalRowSize(layout, fitted),
  } as CSSProperties;
}

/** What the frame shares with the panes of an open workspace. */
interface FrameState {
  readonly layout: LayoutStore;
  /** The terminal's visibility state alone, so readers skip drag frames that do not change it. */
  readonly terminalState: Subscribable<TerminalState>;
  readonly phone: Subscribable<boolean>;
  readonly pane: Subscribable<PhonePane>;
  readonly stage: Subscribable<BootStage>;
  readonly dragging: Subscribable<boolean>;
  /** The space the panes share, and the saved layout fitted into it. */
  readonly space: Subscribable<Space>;
  readonly fitted: Subscribable<Fitted>;
  readonly rootElement: Subscribable<HTMLElement | null>;
  setPane(pane: PhonePane): void;
  setStage(stage: BootStage): void;
  setDragging(dragging: boolean): void;
  setRootElement(element: HTMLElement | null): void;
  dispose(): void;
}

/** Created once per workbench, and disposed when it unmounts. */
function createFrame(workspaceId: string): FrameState {
  applyStoredTheme();
  const stage = createSubscribable<BootStage>("storage");
  const pane = createSubscribable<PhonePane>("files");
  const dragging = createSubscribable(false);
  const rootElement = createSubscribable<HTMLElement | null>(null);
  const layout = createLayoutStore(workspaceId);
  const spaceController = createPaneSpace();
  const phoneController = createMediaQuery(PHONE_QUERY);
  const fitted = createSubscribable<Fitted>(
    fitLayout(layout.layout.getSnapshot(), spaceController.space.getSnapshot()),
  );
  const syncFitted = () =>
    fitted.set(fitLayout(layout.layout.getSnapshot(), spaceController.space.getSnapshot()));
  const unsubLayout = layout.layout.subscribe(syncFitted);
  const unsubSpace = spaceController.space.subscribe(syncFitted);
  const terminalState = createDerivedSubscribable(layout.layout, (current) => current.terminalState);
  return {
    layout,
    terminalState,
    phone: phoneController.matches,
    pane,
    stage,
    dragging,
    space: spaceController.space,
    fitted,
    rootElement,
    setPane: (next) => pane.set(next),
    setStage: (next) => stage.set(next),
    setDragging: (next) => dragging.set(next),
    setRootElement: (next) => rootElement.set(next),
    dispose() {
      unsubLayout();
      unsubSpace();
      spaceController.dispose();
      phoneController.dispose();
    },
  };
}

/** What one open workspace's panes own: created when they mount, disposed when they unmount. */
interface PaneScope {
  readonly editor: EditorStore;
  readonly explorerStore: EditorStore;
  readonly hotkeys: SprocktHotkeys;
  readonly tabs: Subscribable<number>;
  readonly slotRef: Readonly<Record<PhonePane, (element: HTMLElement | null) => void>>;
  measure(splitter: SplitterName): Room;
  shownSize(splitter: SplitterName): number;
  toggleTerminalCollapsed(): void;
  dispose(): void;
}

function createPanes(session: WorkspaceSession, frame: FrameState): PaneScope {
  const cleanups: (() => void)[] = [];
  const editor = createEditorStore(session);
  cleanups.push(() => editor.dispose());
  cleanups.push(
    session.terminals.onRevealRequest(() => {
      const current = frame.layout.layout.getSnapshot();
      if (!frame.phone.getSnapshot() && current.terminalState !== "open") {
        frame.layout.set(setTerminalState(current, "open"));
      }
    }),
  );
  const live = createDerivedSubscribable(frame.stage, (current) => current !== "moved");
  const presence = trackPresence(session.id, live);
  cleanups.push(() => presence.dispose());
  const slots: Partial<Record<PhonePane, HTMLElement>> = {};
  const rect = (pane: PhonePane) => slots[pane]?.getBoundingClientRect();
  const slotRef = (pane: PhonePane) => (element: HTMLElement | null) => {
    if (element) slots[pane] = element;
    else delete slots[pane];
  };

  // On a phone, opening a file shows it: from the tree on every tap, even of the file already
  // open, and from anywhere else (quick open) when the open file changes.
  const showCode = () => {
    if (frame.phone.getSnapshot()) frame.setPane("code");
  };
  const explorerStore: EditorStore = {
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
    if (frame.phone.getSnapshot()) {
      frame.setPane(pane);
    } else if (pane === "files" && !current.explorerOpen) {
      frame.layout.set(setOpen(current, "explorer", true));
    } else if (pane === "preview" && !current.previewOpen) {
      frame.layout.set(setOpen(current, "preview", true));
    } else if (pane === "terminal" && current.terminalState !== "open") {
      frame.layout.set(setTerminalState(current, "open"));
    }
    queueMicrotask(() => {
      if (pane === "terminal") {
        const focusedTerm = session.terminals.tabs.getSnapshot().focused;
        if (focusedTerm) {
          session.terminals.handle(focusedTerm)?.focus();
          return;
        }
      }
      focusPane(pane);
    });
  };
  const togglePane = (splitter: SplitterName, slot: PhonePane) => {
    if (frame.phone.getSnapshot()) {
      frame.setPane(frame.pane.getSnapshot() === slot ? "code" : slot);
      return;
    }
    const current = frame.layout.layout.getSnapshot();
    const nextOpen = !isOpen(current, splitter);
    frame.layout.set(setOpen(current, splitter, nextOpen));
    queueMicrotask(() => {
      if (nextOpen && slot === "terminal") {
        const focusedTerm = session.terminals.tabs.getSnapshot().focused;
        if (focusedTerm) {
          session.terminals.handle(focusedTerm)?.focus();
          return;
        }
      }
      focusPane(nextOpen ? slot : "code");
    });
  };
  // The title bar's search field and the phone's search button open the editor's quick open.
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
    slotRef: {
      files: slotRef("files"),
      code: slotRef("code"),
      preview: slotRef("preview"),
      terminal: slotRef("terminal"),
    },
    /** The room a handle's pane shares, measured once per drag or key press. */
    measure(splitter) {
      if (splitter === "preview")
        return { extent: (rect("code")?.width ?? 0) + (rect("preview")?.width ?? 0) };
      if (splitter === "terminal") {
        return { extent: (rect("code")?.height ?? 0) + (rect("terminal")?.height ?? 0) };
      }
      return { extent: innerWidth };
    },
    /** A pane's size on screen; 0 when closed or minimized. */
    shownSize(splitter) {
      const current = frame.layout.layout.getSnapshot();
      if (splitter === "terminal") {
        return current.terminalState === "open" ? (rect("terminal")?.height ?? 0) : 0;
      }
      if (!isOpen(current, splitter)) return 0;
      if (splitter === "explorer") return rect("files")?.width ?? 0;
      return rect("preview")?.width ?? 0;
    },
    toggleTerminalCollapsed() {
      frame.layout.set(toggleTerminalCollapsed(frame.layout.layout.getSnapshot()));
    },
    dispose() {
      cleanups.reverse();
      for (const cleanup of cleanups) cleanup();
    },
  };
}

/** A resize handle. It reads the fitted sizes itself, so a drag re-renders only the handles. */
function Handle(props: {
  splitter: SplitterName;
  label: string;
  controls: PhonePane;
  frame: FrameState;
  panes: PaneScope;
}) {
  const { splitter, frame, panes } = props;
  const fitted = useSubscribable(frame.fitted);
  const space = useSubscribable(frame.space);
  const valueNow = ariaValue(fitted, splitter, space);
  return (
    <Splitter
      splitter={splitter}
      label={props.label}
      controls={`wb-slot-${props.controls}`}
      store={frame.layout}
      measureSpace={() => frame.space.getSnapshot()}
      measureSize={() => panes.shownSize(splitter)}
      valueNow={valueNow}
      onDragging={frame.setDragging}
    />
  );
}

/** The phone tab bar, reading the dirty mark itself so an edit re-renders only the bar. */
function PhoneTabs(props: { frame: FrameState; editor: EditorStore }) {
  const pane = useSubscribable(props.frame.pane);
  const dirty = useSubscribable(props.editor.dirty);
  return <PaneSwitcher pane={pane} onPick={props.frame.setPane} dirty={dirty} />;
}

function PanesBody(props: { session: WorkspaceSession; frame: FrameState; panes: PaneScope }) {
  const { session, frame, panes } = props;
  const phone = useSubscribable(frame.phone);
  const pane = useSubscribable(frame.pane);
  const terminalState = useSubscribable(frame.terminalState);

  const slot = (name: PhonePane) => ({
    id: `wb-slot-${name}`,
    ref: panes.slotRef[name],
    "data-slot": name,
    "data-shown": pane === name ? "" : undefined,
  });
  const handle = (splitter: SplitterName, label: string, controls: PhonePane) => (
    <Handle splitter={splitter} label={label} controls={controls} frame={frame} panes={panes} />
  );

  return (
    <WorkspaceContext.Provider value={session}>
      <div className="wb-slot wb-explorer" {...slot("files")}>
        <Explorer store={panes.explorerStore} />
      </div>
      {handle("explorer", ui.workbench.resizeExplorer, "files")}
      <div className="wb-slot wb-editor wb-card" {...slot("code")}>
        <EditorPane store={panes.editor} hotkeys={panes.hotkeys} />
      </div>
      {handle("preview", ui.workbench.resizePreview, "preview")}
      <div className="wb-slot wb-preview wb-card" {...slot("preview")}>
        <PreviewPane />
      </div>
      {handle("terminal", ui.workbench.resizeTerminal, "terminal")}
      <div className="wb-slot wb-terminal wb-card" {...slot("terminal")}>
        <TerminalPanel
          scheme={colorScheme}
          hotkeys={panes.hotkeys.adapter}
          collapsed={terminalState === "collapsed" && !phone}
          shown={phone ? pane === "terminal" : terminalState !== "hidden"}
          onToggleCollapsed={panes.toggleTerminalCollapsed}
          onOpenFile={(path, location) =>
            panes.explorerStore.open(path, { ...location, focus: shouldAutoFocusEditor() })
          }
        />
      </div>
      <StatusBar tabs={panes.tabs} />
      <PhoneTabs frame={frame} editor={panes.editor} />
    </WorkspaceContext.Provider>
  );
}

/**
 * Owns one workspace from the start of its boot to the end of its teardown. Leaving the page
 * while it boots, or while it waits for storage another tab holds, is safe: closing aborts the
 * boot, the turnstile disposes the runtime, and the next workspace waits for that.
 *
 * The open and its close are one effect: every props here are fixed for the component's life
 * (the workbench gives a take-over a new key), so it runs once per mount and opens exactly one
 * runtime, and unmounting closes it. On unmount React runs this cleanup before the panes' own;
 * the runtime still goes last, because closing awaits the session before it disposes anything.
 */
const Opened = memo(function Opened(props: {
  id: string;
  takeOver: boolean;
  frame: FrameState;
  onSession(session: WorkspaceSession | undefined): void;
}) {
  const { id, takeOver, frame, onSession } = props;
  // Plain state, not Suspense: a boot still loading would suspend the whole workbench, and a tab
  // waiting for storage has to keep showing why it waits.
  const [session, setSession] = useState<WorkspaceSession>();
  const [panes, setPanes] = useState<PaneScope>();
  const [failure, setFailure] = useState<string>();
  const stage = useSubscribable(frame.stage);

  useEffect(() => {
    if (!session) return;
    const next = createPanes(session, frame);
    setPanes(next);
    return () => {
      next.dispose();
      setPanes(undefined);
    };
  }, [session, frame]);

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
      onSession(opened);
    };
    const failed = (error: unknown): void => {
      // A boot that was aborted by closing fails too; that is not an error to show.
      if (!closed) setFailure(error instanceof Error ? error.message : String(error));
    };
    opening.session.then(started, failed);
    return () => {
      closed = true;
      removeFixture?.();
      onSession(undefined);
      void opening.close();
    };
  }, [id, takeOver, frame, onSession]);

  if (failure !== undefined) return <BootProgress workspaceId={id} stage={stage} error={failure} />;
  if (!session || !panes) return <BootProgress workspaceId={id} stage={stage} />;
  return <PanesBody session={session} frame={frame} panes={panes} />;
});

/** Whether the workspace is open in another tab, asked once this page's last one is gone. */
async function openElsewhere(id: string): Promise<boolean> {
  await workspaceTurnstile.idle();
  // If storage cannot even be inspected, opening it reports the real error.
  return workspaceIsOpenElsewhere(id).catch(() => false);
}

/**
 * How long storage may stay "waiting" before the workbench says another tab has the workspace.
 * An open with nobody in the way passes through that state for a moment.
 */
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

/**
 * The `<main>` element and its layout attributes. It reads the layout itself, so a drag
 * re-renders this element and not the panes passed in as children.
 */
function Frame(props: { frame: FrameState; children: ReactNode }) {
  const { frame } = props;
  const [rootEl, setRootEl] = useState<HTMLElement | null>(null);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const stage = useSubscribable(frame.stage);
  const pane = useSubscribable(frame.pane);
  const phone = useSubscribable(frame.phone);
  const dragging = useSubscribable(frame.dragging);
  const layout = useSubscribable(frame.layout.layout);
  const fitted = useSubscribable(frame.fitted);
  const handleKeyboardChange = useCallback(
    (_insetPx: number, open: boolean) => {
      setKeyboardOpen(phone && open);
    },
    [phone],
  );
  useKeyboardInset({ onChange: handleKeyboardChange });
  useLongPressContextMenu(rootEl);
  const handleRootRef = useCallback(
    (element: HTMLElement | null) => {
      setRootEl(element);
      frame.setRootElement(element);
    },
    [frame],
  );
  return (
    <main
      ref={handleRootRef}
      className={dragging ? "workbench is-dragging" : "workbench"}
      data-testid="workbench"
      data-sprockt-theme=""
      data-wb-theme-scope=""
      data-keyboard-open={phone && keyboardOpen ? "true" : undefined}
      data-stage={stage}
      data-pane={pane}
      data-explorer={layout.explorerOpen ? "open" : "closed"}
      data-preview={layout.previewOpen ? "open" : "closed"}
      data-terminal={layout.terminalState}
      style={frameStyle(layout, fitted)}
    >
      <FileIconSprite />
      <WorkbenchPortalProvider>{props.children}</WorkbenchPortalProvider>
    </main>
  );
}

const goHome = () => navigate({ kind: "landing" });

function WorkbenchBody(props: { id: string; frame: FrameState }) {
  const { id, frame } = props;
  const stage = useSubscribable(frame.stage);
  const [session, setSession] = useState<WorkspaceSession>();
  // The quick answer, before anything is started. It can be out of date a moment later, so it
  // only decides what is shown first: an ordinary open never takes storage from another tab.
  // Undefined while the answer is still on its way.
  const [elsewhere, setElsewhere] = useState<boolean>();
  const [takeOver, setTakeOver] = useState(false);
  const [queued, setQueued] = useState(false);

  useEffect(() => void openElsewhere(id).then(setElsewhere), [id]);
  useEffect(() => {
    if (stage !== "waiting") return void setQueued(false);
    const timer = setTimeout(() => setQueued(true), WAIT_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [stage]);

  // Attached tabs share the workspace: storage that waits there (a host handing over) is not
  // another tab holding it, and there is nothing to take over.
  const busy = TAB_POLICY !== "attach" && !takeOver && (elsewhere === true || queued);
  const starts = takeOver || elsewhere === false;

  return (
    <Frame frame={frame}>
      <TitleBar
        workspaceId={id}
        session={session}
        onHome={goHome}
        // Only a session that started is shared; a failed or closed boot leaves it undefined.
        controls={session ? <ShareButton session={session} /> : null}
      />
      <ActivityBar layout={frame.layout} />
      {/* The boot stage for assistive technology and tests; the boot card shows it on screen. */}
      <span className="sr-only" role="status" data-testid="boot-stage">
        {stage === "moved" ? ui.tabs.movedShort : currentStepLabel(stage)}
      </span>
      {elsewhere === undefined ? <BootProgress workspaceId={id} stage="storage" /> : null}
      {/* Taking the workspace starts a fresh open, so the waiting one is closed first. */}
      {starts ? (
        <Opened
          key={takeOver ? "take-over" : "open"}
          id={id}
          takeOver={takeOver}
          frame={frame}
          onSession={setSession}
        />
      ) : null}
      {/* Opening here takes the workspace away from the other tab, so the person is asked. */}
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
    </Frame>
  );
}

export function Workbench(props: { id: string }) {
  const [frame, setFrame] = useState<FrameState>();
  useEffect(() => {
    const next = createFrame(props.id);
    setFrame(next);
    return () => {
      next.dispose();
      setFrame(undefined);
    };
  }, [props.id]);
  return frame ? <WorkbenchBody id={props.id} frame={frame} /> : null;
}
