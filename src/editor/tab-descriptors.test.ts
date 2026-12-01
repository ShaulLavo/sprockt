import { describe, expect, test } from "bun:test";
import { createSubscribable } from "@shaulavo/workbench/core";
import { EDITOR_COPY } from "./copy";
import type { EditorStore } from "./store";
import { buildSprocktEditorTabs } from "./tab-descriptors";

function makeStore(
  tabs: readonly { readonly path: string; readonly preview: boolean }[],
  options?: {
    readonly dirty?: ReadonlySet<string>;
    readonly missing?: ReadonlySet<string>;
  },
): EditorStore {
  return {
    tabs: createSubscribable(tabs),
    hasUnsaved: (path: string) => options?.dirty?.has(path) ?? false,
    buffers: {
      get: (path: string) =>
        options?.missing?.has(path) ? { missing: createSubscribable(true) } : undefined,
    },
  } as unknown as EditorStore;
}

describe("buildSprocktEditorTabs", () => {
  test("projects labels, disambiguation hints, tones, and dirty/missing metadata", () => {
    const store = makeStore(
      [
        { path: "index.ts", preview: false },
        { path: "src/index.ts", preview: true },
        { path: "\u0000unsaved:1/notes/draft.md", preview: false },
      ],
      {
        dirty: new Set(["src/index.ts", "\u0000unsaved:1/notes/draft.md"]),
        missing: new Set(["\u0000unsaved:1/notes/draft.md"]),
      },
    );

    const descriptors = buildSprocktEditorTabs(store);
    expect(descriptors).toHaveLength(3);
    expect(descriptors[0]).toMatchObject({
      id: "index.ts",
      label: "index.ts",
      hint: "/",
      title: "index.ts",
      preview: false,
      dirty: false,
      missing: false,
    });
    expect(descriptors[1]).toMatchObject({
      id: "src/index.ts",
      label: "index.ts",
      hint: "src",
      title: "src/index.ts",
      preview: true,
      dirty: true,
      missing: false,
    });
    expect(descriptors[2]).toMatchObject({
      id: "\u0000unsaved:1/notes/draft.md",
      label: "draft.md",
      hint: undefined,
      title: `notes/draft.md · ${EDITOR_COPY.deletedFile}`,
      preview: false,
      dirty: true,
      missing: true,
    });
  });
});
