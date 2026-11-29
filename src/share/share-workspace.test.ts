import { describe, expect, test } from "bun:test";
import { textEncoder } from "../lib/bytes";
import { findTemplate } from "../templates/catalog";
import { encodeShareFragment } from "./share";
import { createShareLink, prepareShare, restoreShare, type ShareSource } from "./share-workspace";

function workspace(files: Readonly<Record<string, string>>): ShareSource {
  const bytes = new Map(Object.entries(files).map(([path, text]) => [path, textEncoder.encode(text)]));
  return { list: async () => Array.from(bytes.keys()), readBytes: async (path) => bytes.get(path) };
}

describe("prepareShare, what the Share control shows", () => {
  test("a failed listing or read becomes a message, never a rejection", async () => {
    const failingList = {
      list: () => Promise.reject(new Error("listing failed")),
      readBytes: async () => undefined,
    };
    expect(await prepareShare(failingList, "https://sprockt.dev")).toEqual({
      kind: "error",
      message: "Could not create share link: listing failed",
    });
    const failingRead = {
      list: async () => ["a.txt"],
      readBytes: () => Promise.reject(new Error("read failed")),
    };
    expect(await prepareShare(failingRead, "https://sprockt.dev")).toMatchObject({ kind: "error" });
  });

  test("a workspace that fits gives a link, one that does not says it is too big", async () => {
    expect(await prepareShare(workspace({ "a.txt": "a" }), "https://sprockt.dev")).toMatchObject({
      kind: "link",
    });
    const random = new Uint8Array(64 * 1024);
    crypto.getRandomValues(random);
    const big = { list: async () => ["big.bin"], readBytes: async () => random };
    expect(await prepareShare(big, "https://sprockt.dev")).toEqual({
      kind: "error",
      message: "This workspace is too large for a share link. Download it as a ZIP instead.",
    });
  });
});

describe("share links from a workspace", () => {
  test("a saved starter link restores the captured files after the source changes", async () => {
    const starter = findTemplate("vanilla");
    if (!starter) throw new Error("expected the vanilla starter");
    const current: Record<string, string> = { ...starter.files, ".sprockt/stray.json": "{}" };
    const source: ShareSource = {
      list: async () => Object.keys(current),
      readBytes: async (path) => {
        const contents = current[path];
        return contents === undefined ? undefined : textEncoder.encode(contents);
      },
    };
    const link = await createShareLink(source, "https://sprockt.dev");
    if (!link.ok) throw new Error("expected a link");
    expect(link.url).toMatch(/^https:\/\/sprockt\.dev\/s#share=[A-Za-z0-9_-]+$/);
    current["index.html"] = "<h1>New starter</h1>";
    current["new-file.txt"] = "added later";
    const restored = await restoreShare(new URL(link.url).hash);
    expect(restored).toEqual(
      Object.fromEntries(
        Object.entries(starter.files).map(([path, contents]) => [path, textEncoder.encode(contents)]),
      ),
    );
  });

  test("restore skips metadata paths, and a damaged link yields no files", async () => {
    const link = await encodeShareFragment([
      { path: ".sprockt/workspace.json", bytes: textEncoder.encode("{}") },
      { path: "a.txt", bytes: textEncoder.encode("a") },
    ]);
    if (!link.ok) throw new Error("expected a link");
    expect(await restoreShare(link.fragment)).toEqual({ "a.txt": textEncoder.encode("a") });
    expect(await restoreShare("#share=broken")).toBeUndefined();
  });

  test("a workspace too big for a link says so", async () => {
    const random = new Uint8Array(64 * 1024);
    crypto.getRandomValues(random);
    const big = { list: async () => ["big.bin"], readBytes: async () => random };
    expect(await createShareLink(big, "https://sprockt.dev")).toMatchObject({ ok: false, reason: "too-big" });
  });
});
