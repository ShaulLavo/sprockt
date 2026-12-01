// Ground-aligned terminal replay ring with a bounded ECMA-48 sequence-boundary tracker and
// UTF-8 code-point preservation. Ensures late-attaching views (live, exited, or boot-failed)
// always start and end replay at a known ECMA-48 Ground and UTF-8 code-point boundary.

export const MAX_REPLAY_BYTES = 256 * 1024;
export const MAX_SEQUENCE_BUFFER_BYTES = 64 * 1024;
const MAX_GROUND_CHUNK_BYTES = 4 * 1024;

type ParserState = "ground" | "escape" | "csi" | "osc" | "osc_esc" | "string" | "string_esc";

type SequenceScanResult =
  | { readonly kind: "pending" }
  | { readonly kind: "ground"; readonly end: number }
  | { readonly kind: "cancelled"; readonly restartOffset: number; readonly prependEsc: boolean };

export interface ReplayGroundTransition {
  /**
   * The complete buffered sequence (`<= 64 KiB`) or completed UTF-8 code point that returned the
   * parser to `Ground`, or `null` when an oversized (`> 64 KiB`) sequence was dropped.
   */
  readonly completedSequence: Uint8Array | null;
  /** Remaining bytes from the incoming chunk starting strictly at `Ground`. */
  readonly postBoundary: Uint8Array;
}

export interface ReplayRingFeedResult {
  /**
   * Present when the feed began mid-sequence or mid-UTF-8 code point (`!inGround`) and crossed
   * back into `Ground` during this chunk. Callers with views in `awaitingSequenceGround` deliver
   * `completedSequence` (with `sendReply: null`) before forwarding `postBoundary` as live output.
   */
  readonly groundTransition: ReplayGroundTransition | null;
}

function concatBytes(chunks: readonly Uint8Array[], totalLength: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!.slice();
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function prependByte(prefix: number, rest: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + rest.byteLength);
  out[0] = prefix;
  out.set(rest, 1);
  return out;
}

function utf8LeadLength(byte: number): number {
  if (byte >= 0xc2 && byte <= 0xdf) return 2;
  if (byte >= 0xe0 && byte <= 0xef) return 3;
  if (byte >= 0xf0 && byte <= 0xf4) return 4;
  return 1;
}

function isValidUtf8Continuation(lead: number, position: number, byte: number): boolean {
  if (position === 1 && lead === 0xe0) return byte >= 0xa0 && byte <= 0xbf;
  if (position === 1 && lead === 0xed) return byte >= 0x80 && byte <= 0x9f;
  if (position === 1 && lead === 0xf0) return byte >= 0x90 && byte <= 0xbf;
  if (position === 1 && lead === 0xf4) return byte >= 0x80 && byte <= 0x8f;
  return byte >= 0x80 && byte <= 0xbf;
}

function matchesUtf8Prefix(slice: Uint8Array, start: number, len: number): boolean {
  const lead = slice[start]!;
  for (let k = 1; k < len; k += 1) {
    if (!isValidUtf8Continuation(lead, k, slice[start + k]!)) return false;
  }
  return true;
}

function trailingIncompleteUtf8Length(slice: Uint8Array): number {
  const maxCheck = Math.min(3, slice.byteLength);
  for (let len = 1; len <= maxCheck; len += 1) {
    const start = slice.byteLength - len;
    const expected = utf8LeadLength(slice[start]!);
    if (expected > len && matchesUtf8Prefix(slice, start, len)) return len;
  }
  return 0;
}

function utf8SafeSplitEnd(slice: Uint8Array, offset: number, maxEnd: number): number {
  if (maxEnd >= slice.byteLength) return slice.byteLength;
  const incomplete = trailingIncompleteUtf8Length(slice.subarray(offset, maxEnd));
  if (incomplete > 0 && maxEnd - incomplete > offset) return maxEnd - incomplete;
  return maxEnd;
}

function stepEscapeState(byte: number): ParserState {
  if (byte === 0x18 || byte === 0x1a) return "ground";
  if (byte === 0x1b) return "escape";
  if (byte < 0x20 || byte === 0x7f || (byte >= 0x20 && byte <= 0x2f)) return "escape";
  if (byte === 0x5b) return "csi"; // [
  if (byte === 0x5d) return "osc"; // ]
  if (byte === 0x50 || byte === 0x58 || byte === 0x5e || byte === 0x5f) return "string"; // P X ^ _
  return "ground";
}

function stepSequenceByte(
  state: Exclude<ParserState, "ground">,
  byte: number,
): ParserState | "cancel_current" | "cancel_previous" {
  if (state === "escape") {
    if (byte === 0x1b) return "cancel_current";
    return stepEscapeState(byte);
  }
  if (state === "csi") {
    if (byte === 0x1b) return "cancel_current";
    if (byte === 0x18 || byte === 0x1a) return "ground";
    if (byte >= 0x40 && byte <= 0x7e) return "ground";
    return "csi";
  }
  if (state === "osc") {
    if (byte === 0x07 || byte === 0x18 || byte === 0x1a) return "ground";
    if (byte === 0x1b) return "osc_esc";
    return "osc";
  }
  if (state === "osc_esc") {
    if (byte === 0x5c) return "ground"; // ST: ESC \
    return "cancel_previous";
  }
  if (state === "string") {
    if (byte === 0x18 || byte === 0x1a) return "ground";
    if (byte === 0x1b) return "string_esc";
    return "string";
  }
  // string_esc
  if (byte === 0x5c) return "ground"; // ST: ESC \
  return "cancel_previous";
}

export class TerminalReplayRing {
  private readonly maxReplayBytes: number;
  private readonly maxSequenceBytes: number;
  private readonly records: (Uint8Array | undefined)[] = [];
  private recordHead = 0;
  private totalReplayBytes = 0;
  private state: ParserState = "ground";
  private sequenceParts: Uint8Array[] = [];
  private sequenceBytes = 0;
  private overflowed = false;
  private pendingUtf8: number[] = [];
  private pendingUtf8Expected = 0;

  constructor(maxReplayBytes = MAX_REPLAY_BYTES, maxSequenceBytes = MAX_SEQUENCE_BUFFER_BYTES) {
    this.maxReplayBytes = maxReplayBytes;
    this.maxSequenceBytes = maxSequenceBytes;
  }

  get inGround(): boolean {
    return this.state === "ground" && this.pendingUtf8.length === 0;
  }

  get isOverflowed(): boolean {
    return this.overflowed;
  }

  get bufferedSequenceBytes(): number {
    return this.sequenceBytes;
  }

  get retainedBytes(): number {
    return this.totalReplayBytes;
  }

  snapshot(): readonly Uint8Array[] {
    if (this.recordHead >= this.records.length) return [];
    return this.records.slice(this.recordHead) as Uint8Array[];
  }

  clear(): void {
    this.records.length = 0;
    this.recordHead = 0;
    this.totalReplayBytes = 0;
  }

  feed(chunk: Uint8Array): ReplayRingFeedResult {
    if (chunk.byteLength === 0) return { groundTransition: null };

    if (this.pendingUtf8.length > 0) return this.continuePendingUtf8(chunk);
    if (this.state !== "ground") return this.continuePendingSequence(chunk);

    this.feedFromGround(chunk, 0);
    return { groundTransition: null };
  }

  private continuePendingUtf8(chunk: Uint8Array): ReplayRingFeedResult {
    const lead = this.pendingUtf8[0]!;
    let consumed = 0;
    while (consumed < chunk.byteLength && this.pendingUtf8.length < this.pendingUtf8Expected) {
      const byte = chunk[consumed]!;
      if (!isValidUtf8Continuation(lead, this.pendingUtf8.length, byte)) break;
      this.pendingUtf8.push(byte);
      consumed += 1;
    }
    const stillIncomplete =
      this.pendingUtf8.length < this.pendingUtf8Expected && consumed === chunk.byteLength;
    if (stillIncomplete) return { groundTransition: null };

    const completed = Uint8Array.from(this.pendingUtf8);
    this.pendingUtf8.length = 0;
    this.pendingUtf8Expected = 0;
    this.pushRecord(completed);
    const postBoundary = chunk.subarray(consumed);
    this.feedFromGround(chunk, consumed);
    return { groundTransition: { completedSequence: completed, postBoundary } };
  }

  private continuePendingSequence(chunk: Uint8Array): ReplayRingFeedResult {
    const scan = this.scanSequence(chunk, 0, this.sequenceBytes, this.overflowed);
    if (scan.kind === "pending") {
      this.appendToSequence(chunk);
      return { groundTransition: null };
    }
    if (scan.kind === "cancelled") {
      // Only reached when an oversized (>64 KiB) sequence was cancelled by a new ESC.
      this.resetSequence();
      const resumed = scan.prependEsc ? prependByte(0x1b, chunk) : chunk.subarray(scan.restartOffset);
      this.feedFromGround(resumed, 0);
      return { groundTransition: { completedSequence: null, postBoundary: resumed } };
    }
    const completedSequence = this.finishSequence(chunk.subarray(0, scan.end));
    const postBoundary = chunk.subarray(scan.end);
    this.feedFromGround(chunk, scan.end);
    return { groundTransition: { completedSequence, postBoundary } };
  }

  private feedFromGround(chunk: Uint8Array, start: number): void {
    let pos = start;
    while (pos < chunk.byteLength) {
      const escIdx = chunk.indexOf(0x1b, pos);
      const textEnd = escIdx < 0 ? chunk.byteLength : escIdx;
      if (textEnd > pos) {
        this.consumeGroundText(chunk.subarray(pos, textEnd), escIdx < 0);
        pos = textEnd;
      }
      if (pos >= chunk.byteLength) break;
      this.state = "escape";
      this.overflowed = false;
      const scan = this.scanSequence(chunk, pos + 1, 1, false);
      if (scan.kind === "pending") {
        this.appendToSequence(chunk.subarray(pos));
        break;
      }
      if (scan.kind === "cancelled") {
        // An inline >64 KiB sequence was cancelled by a new ESC: drop the oversized prefix and
        // restart parsing cleanly from the new ESC.
        this.resetSequence();
        pos = scan.restartOffset;
        continue;
      }
      this.commitCompleteInlineSequence(chunk.subarray(pos, scan.end));
      pos = scan.end;
    }
  }

  private consumeGroundText(slice: Uint8Array, atChunkEnd: boolean): void {
    let commitEnd = slice.byteLength;
    if (atChunkEnd) {
      const incompleteLen = trailingIncompleteUtf8Length(slice);
      if (incompleteLen > 0) {
        commitEnd = slice.byteLength - incompleteLen;
        const tail = slice.subarray(commitEnd);
        this.pendingUtf8 = Array.from(tail);
        this.pendingUtf8Expected = utf8LeadLength(tail[0]!);
      }
    }
    if (commitEnd > 0) this.pushGroundText(slice.subarray(0, commitEnd));
  }

  private scanSequence(
    chunk: Uint8Array,
    start: number,
    priorBytes: number,
    alreadyOverflowed: boolean,
  ): SequenceScanResult {
    let overflowed = alreadyOverflowed;
    let lastRestart: SequenceScanResult | null = null;
    for (let i = start; i < chunk.byteLength; i += 1) {
      if (this.state === "ground") return { kind: "ground", end: i };
      const byte = chunk[i]!;
      const step = stepSequenceByte(this.state, byte);
      const totalBytes = priorBytes + (i - start) + 1;
      if (step === "cancel_current" || step === "cancel_previous") {
        const candidate = this.cancelledAt(step, i);
        if (overflowed || totalBytes > this.maxSequenceBytes) return candidate;
        lastRestart = candidate;
        // Bounded sequence cancelled by a new ESC: keep its bytes (preserving live side effects
        // like ESC-dispatched OSC titles or C0 controls inside a cancelled CSI) and transition
        // directly into the new escape sequence.
        this.state = step === "cancel_current" ? "escape" : stepEscapeState(byte);
        if (this.state === "ground") return { kind: "ground", end: i + 1 };
        continue;
      }
      if (totalBytes > this.maxSequenceBytes) {
        if (lastRestart) return lastRestart;
        overflowed = true;
      }
      this.state = step;
      if (this.state === "ground") return { kind: "ground", end: i + 1 };
    }
    return { kind: "pending" };
  }

  private cancelledAt(step: "cancel_current" | "cancel_previous", index: number): SequenceScanResult {
    if (step === "cancel_current") {
      return { kind: "cancelled", restartOffset: index, prependEsc: false };
    }
    return index > 0
      ? { kind: "cancelled", restartOffset: index - 1, prependEsc: false }
      : { kind: "cancelled", restartOffset: 0, prependEsc: true };
  }

  private resetSequence(): void {
    this.sequenceParts.length = 0;
    this.sequenceBytes = 0;
    this.overflowed = false;
    this.state = "ground";
  }

  private appendToSequence(slice: Uint8Array): void {
    if (this.overflowed || slice.byteLength === 0) return;
    if (this.sequenceBytes + slice.byteLength > this.maxSequenceBytes) {
      this.overflowed = true;
      this.sequenceParts.length = 0;
      this.sequenceBytes = 0;
      return;
    }
    this.sequenceParts.push(slice.slice());
    this.sequenceBytes += slice.byteLength;
  }

  private finishSequence(suffix: Uint8Array): Uint8Array | null {
    const wasOverflowed = this.overflowed;
    const exceedsCap = this.sequenceBytes + suffix.byteLength > this.maxSequenceBytes;
    if (wasOverflowed || exceedsCap) {
      this.resetSequence();
      return null;
    }
    if (suffix.byteLength > 0) {
      this.sequenceParts.push(suffix);
      this.sequenceBytes += suffix.byteLength;
    }
    const complete = concatBytes(this.sequenceParts, this.sequenceBytes);
    this.resetSequence();
    this.pushRecord(complete);
    return complete;
  }

  private commitCompleteInlineSequence(slice: Uint8Array): void {
    if (slice.byteLength === 0 || slice.byteLength > this.maxSequenceBytes) return;
    this.pushRecord(slice.slice());
  }

  private pushGroundText(slice: Uint8Array): void {
    let offset = 0;
    while (offset < slice.byteLength) {
      const maxEnd = Math.min(offset + MAX_GROUND_CHUNK_BYTES, slice.byteLength);
      const end = utf8SafeSplitEnd(slice, offset, maxEnd);
      this.pushRecord(slice.subarray(offset, end).slice());
      offset = end;
    }
  }

  private pushRecord(record: Uint8Array): void {
    if (record.byteLength === 0 || record.byteLength > this.maxReplayBytes) return;
    this.records.push(record);
    this.totalReplayBytes += record.byteLength;
    while (this.totalReplayBytes > this.maxReplayBytes && this.recordHead < this.records.length) {
      const dropped = this.records[this.recordHead]!;
      this.records[this.recordHead] = undefined;
      this.recordHead += 1;
      this.totalReplayBytes -= dropped.byteLength;
    }
    if (this.recordHead > 64 && this.recordHead * 2 >= this.records.length) {
      this.records.splice(0, this.recordHead);
      this.recordHead = 0;
    }
  }
}
