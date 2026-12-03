import { describe, expect, it } from "bun:test";
import { MAX_REPLAY_BYTES, MAX_SEQUENCE_BUFFER_BYTES, TerminalReplayRing } from "./replay-ring";

const enc = new TextEncoder();
const dec = new TextDecoder();

function decodeAll(chunks: readonly Uint8Array[]): string {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return dec.decode(out);
}

describe("TerminalReplayRing", () => {
  it("clear drops a sequence that began before it, even when the terminator arrives afterwards", () => {
    const ring = new TerminalReplayRing();
    ring.feed(enc.encode("secret output\x1b]0;secret-ti"));
    ring.clear();
    ring.feed(enc.encode("tle\x07after"));
    expect(decodeAll(ring.snapshot())).toBe("after");
    ring.feed(enc.encode("\x1b]0;next\x07"));
    expect(decodeAll(ring.snapshot())).toBe("after\x1b]0;next\x07");
  });

  it("clear drops a code point that began before it and keeps the output after it", () => {
    const ring = new TerminalReplayRing();
    const key = enc.encode("🔑");
    ring.feed(key.subarray(0, 3));
    ring.clear();
    const completion = ring.feed(Uint8Array.from([key[3]!, 0x61]));
    // Views attached before the clear still get the code point; the generation tells them apart.
    expect(dec.decode(completion.groundTransition!.completedSequence!)).toBe("🔑");
    expect(completion.groundTransition!.generation).toBe(0);
    expect(ring.clearGeneration).toBe(1);
    expect(decodeAll(ring.snapshot())).toBe("a");
  });

  it("clear drops an ESC that began before it when it introduces a replacement sequence", () => {
    const ring = new TerminalReplayRing();
    ring.feed(enc.encode("\x1b]0;secret\x1b"));
    ring.clear();
    ring.feed(enc.encode("[31mred"));
    expect(decodeAll(ring.snapshot())).toBe("red");
    ring.feed(enc.encode("\x1b]0;x\x1b"));
    ring.feed(enc.encode("[1mbold"));
    expect(decodeAll(ring.snapshot())).toBe("red\x1b]0;x\x1b\\\x1b[1mbold");
  });

  it("clear keeps a replacement sequence whose ESC arrives after it", () => {
    const ring = new TerminalReplayRing();
    ring.feed(enc.encode("\x1b]0;secret"));
    ring.clear();
    ring.feed(enc.encode("\x1b"));
    ring.feed(enc.encode("[31mred"));
    expect(decodeAll(ring.snapshot())).toBe("\x1b[31mred");
  });

  it("buffers split CSI mode changes and emits complete sequence plus post-boundary text on Ground", () => {
    const ring = new TerminalReplayRing();
    const first = ring.feed(enc.encode("prefix\x1b[?2004"));
    expect(first.groundTransition).toBeNull();
    expect(ring.inGround).toBe(false);
    // Mid-sequence bytes are never written to the replay ring until Ground.
    expect(decodeAll(ring.snapshot())).toBe("prefix");

    const second = ring.feed(enc.encode("hHELLO"));
    expect(ring.inGround).toBe(true);
    expect(second.groundTransition).not.toBeNull();
    expect(dec.decode(second.groundTransition!.completedSequence!)).toBe("\x1b[?2004h");
    expect(dec.decode(second.groundTransition!.postBoundary)).toBe("HELLO");
    expect(decodeAll(ring.snapshot())).toBe("prefix\x1b[?2004hHELLO");
  });

  it("handles split DSR queries cleanly across chunk boundaries", () => {
    const ring = new TerminalReplayRing();
    ring.feed(enc.encode("before\x1b[6"));
    expect(ring.inGround).toBe(false);
    expect(decodeAll(ring.snapshot())).toBe("before");

    const res = ring.feed(enc.encode("nHELLO"));
    expect(ring.inGround).toBe(true);
    expect(dec.decode(res.groundTransition!.completedSequence!)).toBe("\x1b[6n");
    expect(dec.decode(res.groundTransition!.postBoundary)).toBe("HELLO");
  });

  it("drops >64 KiB unfinished OSC sequences immediately and commits zero OSC bytes even after BEL", () => {
    const ring = new TerminalReplayRing();
    ring.feed(enc.encode("START:"));
    const oscHeader = enc.encode("\x1b]0;");
    const bodyChunk = enc.encode("x".repeat(40 * 1024));
    ring.feed(oscHeader);
    ring.feed(bodyChunk);
    expect(ring.inGround).toBe(false);
    expect(ring.isOverflowed).toBe(false);
    expect(ring.bufferedSequenceBytes).toBe(oscHeader.byteLength + bodyChunk.byteLength);

    // Pushing past 64 KiB flips overflowed and releases sequenceBuffer immediately (O(1) memory).
    ring.feed(bodyChunk);
    expect(ring.inGround).toBe(false);
    expect(ring.isOverflowed).toBe(true);
    expect(ring.bufferedSequenceBytes).toBe(0);
    // Replay before BEL contains zero OSC bytes.
    expect(decodeAll(ring.snapshot())).toBe("START:");

    // Remaining 220 KiB + BEL + HELLO returns cleanly to Ground with zero OSC bytes committed.
    const tail = enc.encode(`${"y".repeat(220 * 1024)}\x07HELLO`);
    const transition = ring.feed(tail);
    expect(ring.inGround).toBe(true);
    expect(ring.isOverflowed).toBe(false);
    expect(transition.groundTransition?.completedSequence).toBeNull();
    expect(dec.decode(transition.groundTransition!.postBoundary)).toBe("HELLO");
    expect(decodeAll(ring.snapshot())).toBe("START:HELLO");
  });

  it("drops single-chunk >64 KiB OSC sequences without writing any OSC payload to replay", () => {
    const ring = new TerminalReplayRing();
    const giant = enc.encode(`A\x1b]0;${"z".repeat(300 * 1024)}\x07HELLO`);
    ring.feed(giant);
    expect(ring.inGround).toBe(true);
    expect(decodeAll(ring.snapshot())).toBe("AHELLO");
  });

  it("evicts whole Ground-to-Ground records at the 256 KiB cap so replay never starts mid-sequence", () => {
    const ring = new TerminalReplayRing(MAX_REPLAY_BYTES, MAX_SEQUENCE_BUFFER_BYTES);
    const largeSeq = `\x1b]0;${"a".repeat(32 * 1024)}\x07`;
    ring.feed(enc.encode(largeSeq));
    // Fill past 256 KiB with plain text so the 32 KiB OSC record is evicted whole.
    ring.feed(enc.encode("B".repeat(240 * 1024)));
    expect(ring.retainedBytes).toBeLessThanOrEqual(MAX_REPLAY_BYTES);
    const replayed = decodeAll(ring.snapshot());
    expect(replayed.includes("a")).toBe(false);
    expect(replayed.startsWith("B")).toBe(true);
  });

  it("recognizes ST (ESC \\) termination for DCS/APC/OSC sequences", () => {
    const ring = new TerminalReplayRing();
    ring.feed(enc.encode("\x1bPq#0;2;0;0;0"));
    expect(ring.inGround).toBe(false);
    const res = ring.feed(enc.encode("\x1b\\DONE"));
    expect(ring.inGround).toBe(true);
    expect(dec.decode(res.groundTransition!.completedSequence!)).toBe("\x1bPq#0;2;0;0;0\x1b\\");
    expect(dec.decode(res.groundTransition!.postBoundary)).toBe("DONE");
    expect(decodeAll(ring.snapshot())).toBe("\x1bPq#0;2;0;0;0\x1b\\DONE");
  });

  it("keeps split multi-byte UTF-8 code points whole across chunk boundaries and eviction", () => {
    const ring = new TerminalReplayRing();
    const euro = enc.encode("é!"); // [0xc3, 0xa9, 0x21]
    const first = ring.feed(Uint8Array.from([0x41, euro[0]!])); // "A" + lead byte of é
    expect(first.groundTransition).toBeNull();
    expect(ring.inGround).toBe(false);
    expect(decodeAll(ring.snapshot())).toBe("A");

    const second = ring.feed(euro.subarray(1)); // continuation byte + "!"
    expect(ring.inGround).toBe(true);
    expect(second.groundTransition).not.toBeNull();
    expect(dec.decode(second.groundTransition!.completedSequence!)).toBe("é");
    expect(dec.decode(second.groundTransition!.postBoundary)).toBe("!");
    expect(decodeAll(ring.snapshot())).toBe("Aé!");

    // At 4 KiB ground chunk boundaries and 256 KiB eviction, no retained record may start with a
    // UTF-8 continuation byte.
    const evictRing = new TerminalReplayRing(MAX_REPLAY_BYTES, MAX_SEQUENCE_BUFFER_BYTES);
    const padded = `${"x".repeat(4095)}é${"y".repeat(4095)}😀`;
    for (let i = 0; i < 40; i += 1) {
      evictRing.feed(enc.encode(padded));
    }
    const snap = evictRing.snapshot();
    expect(snap.length).toBeGreaterThan(0);
    for (const record of snap) {
      expect(record[0]! & 0xc0).not.toBe(0x80);
    }
    expect(decodeAll(snap)).not.toContain("\ufffd");
  });

  it("preserves a new escape sequence when ESC cancels an oversized OSC", () => {
    const ring = new TerminalReplayRing();
    ring.feed(enc.encode(`\x1b]0;${"a".repeat(MAX_SEQUENCE_BUFFER_BYTES)}`));
    expect(ring.inGround).toBe(false);
    expect(ring.isOverflowed).toBe(true);

    const res = ring.feed(enc.encode("\x1b[?2004hHELLO"));
    expect(ring.inGround).toBe(true);
    expect(ring.isOverflowed).toBe(false);
    expect(res.groundTransition).not.toBeNull();
    expect(res.groundTransition!.completedSequence).toBeNull();
    expect(dec.decode(res.groundTransition!.postBoundary)).toBe("\x1b[?2004hHELLO");
    expect(decodeAll(ring.snapshot())).toBe("\x1b[?2004hHELLO");

    // Also when the cancelling ESC sits at the end of the previous chunk.
    const splitRing = new TerminalReplayRing();
    splitRing.feed(enc.encode(`\x1b]0;${"a".repeat(MAX_SEQUENCE_BUFFER_BYTES)}\x1b`));
    expect(splitRing.inGround).toBe(false);
    const splitRes = splitRing.feed(enc.encode("[?2004hHELLO"));
    expect(splitRing.inGround).toBe(true);
    expect(splitRes.groundTransition).toBeNull();
    expect(splitRes.preAttachEscSplit).not.toBeNull();
    expect(splitRes.preAttachEscSplit!.escOffset).toBe(4 + MAX_SEQUENCE_BUFFER_BYTES);
    expect(splitRes.preAttachEscSplit!.closedPrefix).toBeNull();
    expect(dec.decode(splitRes.preAttachEscSplit!.postEscLive)).toBe("\x1b[?2004hHELLO");
    expect(dec.decode(splitRes.preAttachEscSplit!.afterEscTransition!.completedSequence!)).toBe(
      "\x1b[?2004h",
    );
    expect(dec.decode(splitRes.preAttachEscSplit!.afterEscTransition!.postBoundary)).toBe("HELLO");
    expect(decodeAll(splitRing.snapshot())).toBe("\x1b[?2004hHELLO");
  });

  it("tracks cancelling ESC stream offset so pre-attach and post-attach views diverge cleanly", () => {
    // Split across OSC -> isolated ESC -> split CSI ("[6" then "nHELLO").
    const ring = new TerminalReplayRing();
    ring.feed(enc.encode("\x1b]0;Paint"));
    const beforeEscOffset = ring.bytesFed;
    ring.feed(enc.encode("\x1b"));
    const afterEscOffset = ring.bytesFed;
    expect(ring.inGround).toBe(false);

    const part1 = ring.feed(enc.encode("[6"));
    expect(ring.inGround).toBe(false);
    expect(part1.preAttachEscSplit).not.toBeNull();
    expect(part1.preAttachEscSplit!.escOffset).toBe(beforeEscOffset);
    expect(beforeEscOffset).toBeLessThan(afterEscOffset);
    expect(dec.decode(part1.preAttachEscSplit!.closedPrefix!)).toBe("\x1b]0;Paint\x1b\\");
    expect(dec.decode(part1.preAttachEscSplit!.postEscLive)).toBe("\x1b[6");
    expect(part1.preAttachEscSplit!.afterEscTransition).toBeNull();
    // Historical OSC is already committed to replay while the replacement CSI is still pending.
    expect(decodeAll(ring.snapshot())).toBe("\x1b]0;Paint\x1b\\");

    const part2 = ring.feed(enc.encode("nHELLO"));
    expect(ring.inGround).toBe(true);
    expect(part2.preAttachEscSplit).toBeNull();
    expect(dec.decode(part2.groundTransition!.completedSequence!)).toBe("\x1b[6n");
    expect(dec.decode(part2.groundTransition!.postBoundary)).toBe("HELLO");
    expect(decodeAll(ring.snapshot())).toBe("\x1b]0;Paint\x1b\\\x1b[6nHELLO");
  });

  it("preserves bounded sequence effects when ESC starts another sequence", () => {
    // Bounded OSC title dispatched on cancelling ESC (split across chunks): historical OSC closes
    // cleanly with ST while the new CSI starts in postBoundary (so post-attach queries can reply).
    const oscRing = new TerminalReplayRing();
    oscRing.feed(enc.encode("\x1b]0;Paint"));
    expect(oscRing.inGround).toBe(false);
    const oscRes = oscRing.feed(enc.encode("\x1b[?2004hHELLO"));
    expect(oscRing.inGround).toBe(true);
    expect(dec.decode(oscRes.groundTransition!.completedSequence!)).toBe("\x1b]0;Paint\x1b\\");
    expect(dec.decode(oscRes.groundTransition!.postBoundary)).toBe("\x1b[?2004hHELLO");
    expect(decodeAll(oscRing.snapshot())).toBe("\x1b]0;Paint\x1b\\\x1b[?2004hHELLO");

    // Bounded CSI with C0 newline cancelled by ESC (split across chunks): closes with CAN.
    const csiRing = new TerminalReplayRing();
    csiRing.feed(enc.encode("HOME\x1b["));
    expect(csiRing.inGround).toBe(false);
    const csiRes = csiRing.feed(enc.encode("\n\x1b[?2004hHELLO"));
    expect(csiRing.inGround).toBe(true);
    expect(dec.decode(csiRes.groundTransition!.completedSequence!)).toBe("\x1b[\n\x18");
    expect(dec.decode(csiRes.groundTransition!.postBoundary)).toBe("\x1b[?2004hHELLO");
    expect(decodeAll(csiRing.snapshot())).toBe("HOME\x1b[\n\x18\x1b[?2004hHELLO");

    // Inline single-chunk bounded cancellations keep both effects intact as Ground-to-Ground records.
    const inlineRing = new TerminalReplayRing();
    inlineRing.feed(enc.encode("\x1b]0;Paint\x1b[?2004hHOME\x1b[\n\x1b[?2004hHELLO"));
    expect(inlineRing.inGround).toBe(true);
    expect(decodeAll(inlineRing.snapshot())).toBe(
      "\x1b]0;Paint\x1b\\\x1b[?2004hHOME\x1b[\n\x18\x1b[?2004hHELLO",
    );

    // Near-64 KiB bounded OSC followed by split replacement CSI across two chunks preserves CSI.
    const edgeRing = new TerminalReplayRing();
    edgeRing.feed(enc.encode(`\x1b]0;${"a".repeat(MAX_SEQUENCE_BUFFER_BYTES - 6)}`));
    const splitCsiStart = edgeRing.feed(enc.encode("\x1b["));
    expect(edgeRing.inGround).toBe(false);
    expect(splitCsiStart.groundTransition).not.toBeNull();
    expect(dec.decode(splitCsiStart.groundTransition!.postBoundary)).toBe("\x1b[");
    const splitCsiEnd = edgeRing.feed(enc.encode("?2004hHELLO"));
    expect(edgeRing.inGround).toBe(true);
    expect(dec.decode(splitCsiEnd.groundTransition!.completedSequence!)).toBe("\x1b[?2004h");
    expect(dec.decode(splitCsiEnd.groundTransition!.postBoundary)).toBe("HELLO");
    expect(decodeAll(edgeRing.snapshot()).endsWith("\x1b[?2004hHELLO")).toBe(true);
  });

  it("releases evicted byte arrays from the backing records array immediately", () => {
    const ring = new TerminalReplayRing(MAX_REPLAY_BYTES, MAX_SEQUENCE_BUFFER_BYTES);
    const record = enc.encode(`\x1b]0;${"a".repeat(MAX_SEQUENCE_BUFFER_BYTES - 6)}\x07`);
    for (let i = 0; i < 64; i += 1) {
      ring.feed(record);
    }
    expect(ring.retainedBytes).toBeLessThanOrEqual(MAX_REPLAY_BYTES);
    const backing = (ring as unknown as { records: (Uint8Array | undefined)[] }).records;
    const referencedBytes = backing.reduce((sum, entry) => sum + (entry?.byteLength ?? 0), 0);
    expect(referencedBytes).toBe(ring.retainedBytes);
    expect(referencedBytes).toBeLessThanOrEqual(MAX_REPLAY_BYTES);
  });
});
