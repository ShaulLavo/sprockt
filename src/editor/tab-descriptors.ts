import type { EditorTabDescriptor, GroupId } from "@shaulavo/workbench/core";
import { fileTabTone } from "../ui/tab-colors";
import { originalPath } from "./buffers";
import { EDITOR_COPY } from "./copy";
import type { EditorStore } from "./store";

export const SPROCKT_EDITOR_GROUP_ID: GroupId = "main";

const basename = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

const dirname = (path: string): string => {
  const shown = originalPath(path);
  return shown.slice(0, Math.max(shown.lastIndexOf("/"), 0));
};

/** Projects Sprockt's open tabs and buffer dirty/missing flags into workbench tab descriptors. */
export function buildSprocktEditorTabs(store: EditorStore): readonly EditorTabDescriptor[] {
  const tabs = store.tabs.getSnapshot();
  const shared = new Map<string, number>();
  for (const tab of tabs) {
    const name = basename(tab.path);
    shared.set(name, (shared.get(name) ?? 0) + 1);
  }
  return tabs.map((tab): EditorTabDescriptor => {
    const label = basename(tab.path);
    const missing = store.buffers.get(tab.path)?.missing.getSnapshot() ?? false;
    const dirty = store.hasUnsaved(tab.path);
    const hint = (shared.get(label) ?? 0) > 1 ? dirname(tab.path) || "/" : undefined;
    const title = missing ? `${originalPath(tab.path)} · ${EDITOR_COPY.deletedFile}` : tab.path;
    return {
      id: tab.path,
      documentId: tab.path,
      kind: "file",
      path: tab.path,
      label,
      hint,
      title,
      tone: fileTabTone(tab.path),
      preview: tab.preview,
      dirty,
      missing,
    };
  });
}
