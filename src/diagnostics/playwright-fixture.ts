import { registerEditorPlugins } from "../editor/plugins";
import type { WorkspaceSession } from "../workspace/session";
import type { TerminalHandle } from "../terminal/session";

interface EditorObservation {
  text(): string;
  caret(): { path: string; line: number; column: number } | undefined;
}

interface PlaywrightFixture {
  workspace: WorkspaceSession | undefined;
  terminalLines(): string[];
  terminalSize(): ReturnType<TerminalHandle["size"]> | undefined;
  editorText(): string;
  editorCaret?(): ReturnType<EditorObservation["caret"]>;
  registerEditorPlugins: typeof registerEditorPlugins;
}

declare global {
  var sprockt: PlaywrightFixture | undefined;
}

const emptyEditor = () => "";

function focusedTerminal(workspace: WorkspaceSession | undefined): TerminalHandle | undefined {
  const terminals = workspace?.terminals;
  const focused = terminals?.tabs.getSnapshot().focused;
  return focused ? terminals?.handle(focused) : undefined;
}

export function installWorkspaceFixture(workspace: WorkspaceSession): () => void {
  const registrations = new Set<() => void>();
  const fixture: PlaywrightFixture = {
    workspace,
    terminalLines: () => focusedTerminal(fixture.workspace)?.lines() ?? [],
    terminalSize: () => focusedTerminal(fixture.workspace)?.size(),
    editorText: emptyEditor,
    registerEditorPlugins(provider) {
      if (!fixture.workspace) return () => {};
      const unregister = registerEditorPlugins(provider);
      registrations.add(unregister);
      return () => {
        registrations.delete(unregister);
        unregister();
      };
    },
  };
  globalThis.sprockt = fixture;
  return () => {
    if (globalThis.sprockt === fixture) delete globalThis.sprockt;
    fixture.workspace = undefined;
    fixture.editorText = emptyEditor;
    fixture.editorCaret = undefined;
    for (const unregister of registrations) unregister();
    registrations.clear();
  };
}

export function observeEditor(observation: EditorObservation): (() => void) | undefined {
  const fixture = globalThis.sprockt;
  if (!fixture) return;
  fixture.editorText = observation.text;
  fixture.editorCaret = observation.caret;
  return () => {
    if (fixture.editorText !== observation.text) return;
    fixture.editorText = emptyEditor;
    fixture.editorCaret = undefined;
  };
}
