import { describe, expect, test } from "bun:test";
import type { FileEntry } from "../lib/fs/types.ts";
import { compressBytes, textEncoder } from "../lib/bytes.ts";
import { decodeShareFragment, encodeShareFragment, forkFromGitHubUrl, type ShareFile } from "./share.ts";

const file = (path: string, content: string | Uint8Array, mode?: number): FileEntry => ({
  path,
  bytes: typeof content === "string" ? textEncoder.encode(content) : content,
  ...(mode === undefined ? {} : { mode }),
});

const toBase64Url = (bytes: Uint8Array) => bytes.toBase64({ alphabet: "base64url", omitPadding: true });

/** A share fragment holding arbitrary text, to feed the decoder hand-made payloads. */
async function deflatedLink(text: string): Promise<string> {
  return `share=${toBase64Url(await compressBytes(textEncoder.encode(text), "deflate-raw"))}`;
}

async function roundTrip(files: readonly ShareFile[]): Promise<readonly ShareFile[]> {
  const encoded = await encodeShareFragment(files);
  if (!encoded.ok) throw new Error("too big");
  const decoded = await decodeShareFragment(`https://sprockt.dev/#${encoded.fragment}`);
  if (!decoded.ok) throw new Error(decoded.error);
  return decoded.files;
}

describe("share links", () => {
  test("shares the bytes of an executable without recording its mode", async () => {
    const script = file("run.sh", "#!/bin/sh\n", 0o755);
    expect(await roundTrip([script])).toEqual([file("run.sh", "#!/bin/sh\n")]);
  });

  test("restores text and binary files from the production link format", async () => {
    // Captured from the previous encoder with the same blank base used by Share in production.
    const link =
      "share=q1YqUbJSSspJzMtW0lFKU7KKjlbKSM3JydcrqShR0lHKyIzJU4rViVZKysxLLKrUS0kEiToG6Doq6RjGxtYCAA";
    expect(await decodeShareFragment(link)).toEqual({
      ok: true,
      files: [file("hello.txt", "hi\n"), file("binary.dat", new Uint8Array([0, 255, 128]))],
    });
  });

  test("the fragment is URL safe and compressed", async () => {
    const encoded = await encodeShareFragment([file("a.txt", "repeat ".repeat(2000))]);
    if (!encoded.ok) throw new Error("too big");
    expect(encoded.fragment).toMatch(/^share=[A-Za-z0-9_-]+$/);
    expect(encoded.fragment.length).toBeLessThan(200);
  });

  test("reports a snapshot that is too big for a link", async () => {
    const big = new Uint8Array(40_000);
    crypto.getRandomValues(big);
    const result = await encodeShareFragment([file("big.bin", big)]);
    if (result.ok || result.reason !== "too-big") throw new Error("expected too-big");
    expect(result.length).toBeGreaterThan(result.maxLength);
    const small = await encodeShareFragment([file("a", "abc")], { maxLength: 10 });
    expect(small.ok).toBe(false);
  });

  test("accepts the fragment with or without # and alongside other parameters", async () => {
    const encoded = await encodeShareFragment([file("a", "1")]);
    if (!encoded.ok) throw new Error("too big");
    const inputs = [encoded.fragment, `#${encoded.fragment}`, `#theme=dark&${encoded.fragment}`];
    const decoded = await Promise.all(inputs.map((input) => decodeShareFragment(input)));
    expect(decoded.map((result) => result.ok)).toEqual([true, true, true]);
  });

  test.each([
    ["#nothing=here"],
    ["#share=***"],
    ["#share=AAAA"],
    ["#share=AAAAA"],
    ["#share=ab+/"],
    ["deflated:not json"],
    [`deflated:${JSON.stringify({ t: 1, f: [] })}`],
    [`deflated:${JSON.stringify({ t: "blank", f: [["../escape", "x"]] })}`],
    [`deflated:${JSON.stringify({ t: "blank", f: [["a", 5]] })}`],
    [`deflated:${JSON.stringify({ t: "blank", f: [["a", "a+b=", 1]] })}`],
    [`deflated:${JSON.stringify({ t: "vite-react", f: [] })}`],
  ])("rejects the damaged or hostile link %p", async (input) => {
    const link = input.startsWith("deflated:") ? await deflatedLink(input.slice("deflated:".length)) : input;
    expect((await decodeShareFragment(link)).ok).toBe(false);
  });

  test("restores every file byte for byte, including a UTF-8 BOM, empty files and binary", async () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
    const files = [
      file("bom.txt", new Uint8Array(Array.from(bom).concat(Array.from(textEncoder.encode("héllo\r\n"))))),
      file("only-bom.txt", bom),
      file("empty.txt", ""),
      file("nul.txt", "a\u0000b"),
      file("bin.dat", new Uint8Array([0xff, 0xfe, 0x00, 0x80])),
      file("half-utf8.dat", new Uint8Array([0x61, 0xe2, 0x82])),
      file("emoji 名前.md", "🌍   ﻿ mid-file BOM"),
    ];
    expect(await roundTrip(files)).toEqual(files);
  });

  test("never makes a link the decoder would reject", async () => {
    // 9 MiB of repeated text compresses to a short fragment but decodes past the payload ceiling.
    const huge = file("big.txt", "same line again\n".repeat((9 * 1024 * 1024) / 16));
    const result = await encodeShareFragment([huge]);
    expect(result).toMatchObject({ ok: false, reason: "too-big" });
    // A caller-raised maxLength is clamped to what the decoder reads.
    const random = new Uint8Array(1_000_000);
    for (let offset = 0; offset < random.byteLength; offset += 65536)
      crypto.getRandomValues(random.subarray(offset, offset + 65536));
    const clamped = await encodeShareFragment([file("r.bin", random)], { maxLength: 10 * 1024 * 1024 });
    expect(clamped).toMatchObject({ ok: false, reason: "too-big", maxLength: 1024 * 1024 });
  });

  test.each(["./a.txt", "../a", "/abs", "", "a//b", "a/./b"])(
    "refuses the path %p, which the decoder would not restore unchanged",
    async (path) => {
      const result = await encodeShareFragment([file(path, "x")]);
      expect(result).toEqual({ ok: false, reason: "invalid-path", path });
    },
  );

  test.each([
    "null",
    "[]",
    "42",
    '"text"',
    JSON.stringify({ t: "blank", f: [], d: ["src/removed.ts"] }),
    JSON.stringify({ t: "blank", f: {} }),
    JSON.stringify({ t: "blank", f: [null] }),
    JSON.stringify({ t: "blank", f: [["a"]] }),
    JSON.stringify({ t: "blank", f: [["a", "b", 2]] }),
    JSON.stringify({ t: "blank", f: [["a", "b", 0, 0o755]] }),
    JSON.stringify({ t: "blank", f: [["a", "***", 1]] }),
  ])("returns a damaged result, never throws, for the JSON %s", async (shape) => {
    expect(await decodeShareFragment(await deflatedLink(shape))).toEqual({
      ok: false,
      error: "This share link is damaged.",
    });
  });

  test("checks the encoded size before decoding anything", async () => {
    const oversized = `#share=${"A".repeat(1024 * 1024 + 10)}`;
    expect(await decodeShareFragment(oversized)).toEqual({
      ok: false,
      error: "This share link holds too much data.",
    });
    expect(await decodeShareFragment("x".repeat(3 * 1024 * 1024))).toEqual({
      ok: false,
      error: "This share link holds too much data.",
    });
  });

  test("refuses a decompression bomb", async () => {
    const bomb = await compressBytes(new Uint8Array(20 * 1024 * 1024), "deflate-raw");
    const decoded = await decodeShareFragment(`share=${toBase64Url(bomb)}`);
    expect(decoded).toEqual({ ok: false, error: "This share link holds too much data." });
  });
});

describe("forkFromGitHubUrl", () => {
  test("builds an import link", () => {
    expect(forkFromGitHubUrl("https://sprockt.dev", "vitejs", "vite")).toBe(
      "https://sprockt.dev/github/vitejs/vite",
    );
    expect(forkFromGitHubUrl("https://sprockt.dev/", "vitejs", "vite", "main", "packages/create-vite")).toBe(
      "https://sprockt.dev/github/vitejs/vite/tree/main/packages/create-vite",
    );
  });
});
