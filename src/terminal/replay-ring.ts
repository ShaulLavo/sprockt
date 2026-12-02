// Ground-aligned terminal replay ring with a bounded ECMA-48 sequence-boundary tracker and
// UTF-8 code-point preservation. Ensures late-attaching views (live, exited, or boot-failed)
// always start and end replay at a known ECMA-48 Ground and UTF-8 code-point boundary.

export const MAX_REPLAY_BYTES = 256 * 1024;
export const MAX_SEQUENCE_BUFFER_BYTES = 64 * 1024;
const MAX_GROUND_CHUNK_BYTES = 4 * 1024;

const ST_BYTES = Uint8Array.from([0x1b, 0x5c]);
const BACKSLASH_BYTE = Uint8Array.from([0x5c]);
const CAN_BYTE = Uint8Array.from([0x18]);
const EMPTY_BYTES = new Uint8Array(0);

type ParserState = "ground" | "escape" | "csi" | "osc" | "osc_esc" | "string" | "string_esc";

type SequenceScanResult =
  | { readonly kind: "pending" }
  | { readonly kind: "ground"; readonly end: number }
  | {
      readonly kind: "cancelled";
      readonly restartOffset: number;
      readonly prependEsc: boolean;
      readonly cancelledState: Exclude<ParserState, "ground">;
    };

export interface ReplayGroundTransition {
  /**
   * The complete buffered sequence (`<= 64 KiB`) or completed UTF-8 code point that returned the
   * parser to `Ground`, or `null` when an oversized (`> 64 KiB`) sequence was dropped.
   */
  readonly completedSequence: Uint8Array | null;
  /**
   * `clearGeneration` when the completed unit began. A view that attached in a later generation
   * (after a clear) never saw its start and must not receive `completedSequence`.
   */
  readonly generation: number;
  /** Remaining bytes from the incoming chunk starting strictly at `Ground`. */
  readonly postBoundary: Uint8Array;
}

export interface ReplayPreAttachEscSplit {
  /** Stream byte offset of the cancelling `ESC` that ended an earlier chunk. */
  readonly escOffset: number;
  /** Historical sequence closed by that `ESC` (`null` if oversized and dropped). */
  readonly closedPrefix: Uint8Array | null;
  /** `clearGeneration` when the closed sequence began (see `ReplayGroundTransition.generation`). */
  readonly closedPrefixGeneration: number;
  /**
   * Resumed bytes (`0x1b` + incoming chunk) delivered live to waiting views that attached at or
   * before `escOffset` (so the replacement sequence began after their attachment).
   */
  readonly postEscLive: Uint8Array;
  /**
   * Outcome of scanning `postEscLive` as a pre-attachment sequence for views that attached
   * strictly after `escOffset`: `null` while the replacement sequence is still pending, or a
   * `ReplayGroundTransition` once it reaches Ground or is cancelled by a later post-attach `ESC`.
   */
  readonly afterEscTransition: ReplayGroundTransition | null;
}

export interface ReplayRingFeedResult {
  /**
   * Present when the feed resolved a pre-chunk cancelling `ESC` (`osc_esc` / `string_esc`), where
   * views attached at or before `escOffset` receive the replacement sequence live while views
   * attached after `escOffset` keep its replies suppressed until Ground.
   */
  readonly preAttachEscSplit: ReplayPreAttachEscSplit | null;
  /**
   * Present when the feed began mid-sequence or mid-UTF-8 code point (`!inGround`) and crossed
   * back into `Ground` during this chunk. Callers with views in `awaitingSequenceGround` deliver
   * `completedSequence` (with `sendReply: null`) before forwarding `postBoundary` as live output.
   */
  readonly groundTransition: ReplayGroundTransition | null;
}

const EMPTY_FEED_RESULT: ReplayRingFeedResult = {
  preAttachEscSplit: null,
  groundTransition: null,
};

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

/**
 * Terminator appended to close a bounded ESC-cancelled sequence cleanly back to Ground:
 * - OSC cancelled by ESC dispatches its payload in Ghostty, so closing with ST (`ESC \`) preserves
 *   the title/effect while returning to Ground (`BACKSLASH_BYTE` when `ESC` already ended the prior
 *   chunk).
 * - CSI / ESC / string cancelled by ESC executes embedded C0 controls (`\n`, etc.) and aborts on
 *   CAN (`0x18`) cleanly back to Ground.
 */
function cancellationTerminator(
  cancelledState: Exclude<ParserState, "ground">,
  prependEsc: boolean,
): Uint8Array {
  if (cancelledState === "osc_esc") return prependEsc ? BACKSLASH_BYTE : ST_BYTES;
  return CAN_BYTE;
}

export class TerminalReplayRing {
  private readonly maxReplayBytes: number;
  private readonly maxSequenceBytes: number;
  private readonly records: (Uint8Array | undefined)[] = [];
  private recordHead = 0;
  private totalReplayBytes = 0;
  private totalBytesFed = 0;
  private state: ParserState = "ground";
  private pendingEscOffset = -1;
  private sequenceParts: Uint8Array[] = [];
  private sequenceBytes = 0;
  private overflowed = false;
  private pendingUtf8: number[] = [];
  private pendingUtf8Expected = 0;
  private clears = 0;
  /** `clears` when the pending code point or sequence began; older units are never recorded. */
  private pendingGeneration = 0;
  /** `clears` when the pending cancelling `ESC` (`pendingEscOffset`) was fed. */
  private pendingEscGeneration = 0;

  constructor(maxReplayBytes = MAX_REPLAY_BYTES, maxSequenceBytes = MAX_SEQUENCE_BUFFER_BYTES) {
    this.maxReplayBytes = maxReplayBytes;
    this.maxSequenceBytes = maxSequenceBytes;
  }

  get inGround(): boolean {
    return this.state === "ground" && this.pendingUtf8.length === 0;
  }

  get bytesFed(): number {
    return this.totalBytesFed;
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

  /** Number of `clear()` calls so far; views record it when they attach. */
  get clearGeneration(): number {
    return this.clears;
  }

  snapshot(): readonly Uint8Array[] {
    if (this.recordHead >= this.records.length) return [];
    return this.records.slice(this.recordHead) as Uint8Array[];
  }

  /**
   * Drops everything retained so far, including a code point or sequence still in progress: its
   * start was output before the clear, so it must not become a replay record when it completes.
   * Its completion still reaches views attached before the clear (see `clearGeneration`).
   */
  clear(): void {
    this.records.length = 0;
    this.recordHead = 0;
    this.totalReplayBytes = 0;
    this.clears += 1;
  }

  feed(chunk: Uint8Array): ReplayRingFeedResult {
    if (chunk.byteLength === 0) return EMPTY_FEED_RESULT;
    const chunkStartOffset = this.totalBytesFed;
    this.totalBytesFed += chunk.byteLength;

    if (this.pendingUtf8.length > 0) return this.continuePendingUtf8(chunk, chunkStartOffset);
    if (this.state !== "ground") return this.continuePendingSequence(chunk, chunkStartOffset);

    this.feedFromGround(chunk, 0, chunkStartOffset);
    return EMPTY_FEED_RESULT;
  }

  private continuePendingUtf8(chunk: Uint8Array, chunkStartOffset: number): ReplayRingFeedResult {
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
    if (stillIncomplete) return EMPTY_FEED_RESULT;

    const completed = Uint8Array.from(this.pendingUtf8);
    this.pendingUtf8.length = 0;
    this.pendingUtf8Expected = 0;
    const generation = this.pendingGeneration;
    if (generation === this.clears) this.pushRecord(completed);
    const postBoundary = chunk.subarray(consumed);
    this.feedFromGround(chunk, consumed, chunkStartOffset);
    return {
      preAttachEscSplit: null,
      groundTransition: { completedSequence: completed, generation, postBoundary },
    };
  }

  private continuePendingSequence(chunk: Uint8Array, chunkStartOffset: number): ReplayRingFeedResult {
    const generation = this.pendingGeneration;
    const scan = this.scanSequence(chunk, 0, chunkStartOffset);
    if (scan.kind === "pending") {
      this.appendToSequence(chunk);
      return EMPTY_FEED_RESULT;
    }
    if (scan.kind === "cancelled") {
      if (scan.prependEsc) return this.handlePreAttachEscSplit(chunk, scan.cancelledState);
      const prefix = chunk.subarray(0, scan.restartOffset);
      const terminator = cancellationTerminator(scan.cancelledState, false);
      const completedSequence = this.finishSequence(prefix, terminator);
      const resumed = chunk.subarray(scan.restartOffset);
      this.feedFromGround(chunk, scan.restartOffset, chunkStartOffset);
      return {
        preAttachEscSplit: null,
        groundTransition: { completedSequence, generation, postBoundary: resumed },
      };
    }
    const completedSequence = this.finishSequence(chunk.subarray(0, scan.end));
    const postBoundary = chunk.subarray(scan.end);
    this.feedFromGround(chunk, scan.end, chunkStartOffset);
    return { preAttachEscSplit: null, groundTransition: { completedSequence, generation, postBoundary } };
  }

  private handlePreAttachEscSplit(
    chunk: Uint8Array,
    cancelledState: Exclude<ParserState, "ground">,
  ): ReplayRingFeedResult {
    const escOffset = this.pendingEscOffset;
    const terminator = cancellationTerminator(cancelledState, true);
    const closedPrefixGeneration = this.pendingGeneration;
    const closedPrefix = this.finishSequence(EMPTY_BYTES, terminator);
    const postEscLive = prependByte(0x1b, chunk);
    const afterEscTransition = this.scanReplacementSequence(postEscLive, escOffset);
    return {
      preAttachEscSplit: { escOffset, closedPrefix, closedPrefixGeneration, postEscLive, afterEscTransition },
      groundTransition: null,
    };
  }

  private scanReplacementSequence(postEscLive: Uint8Array, escOffset: number): ReplayGroundTransition | null {
    // The replacement sequence begins at the cancelling ESC, which may predate a clear.
    const generation = this.pendingEscGeneration;
    this.pendingGeneration = generation;
    this.state = "escape";
    this.overflowed = false;
    this.pendingEscOffset = -1;
    const nextScan = this.scanSequence(postEscLive, 1, escOffset);
    if (nextScan.kind === "pending") {
      this.appendToSequence(postEscLive);
      return null;
    }
    if (nextScan.kind === "cancelled") {
      const prefix = postEscLive.subarray(0, nextScan.restartOffset);
      const terminator = cancellationTerminator(nextScan.cancelledState, false);
      const completedSequence = this.finishSequence(prefix, terminator);
      const postBoundary = postEscLive.subarray(nextScan.restartOffset);
      this.feedFromGround(postEscLive, nextScan.restartOffset, escOffset);
      return { completedSequence, generation, postBoundary };
    }
    const completedSequence = this.finishSequence(postEscLive.subarray(0, nextScan.end));
    const postBoundary = postEscLive.subarray(nextScan.end);
    this.feedFromGround(postEscLive, nextScan.end, escOffset);
    return { completedSequence, generation, postBoundary };
  }

  private feedFromGround(chunk: Uint8Array, start: number, baseOffset: number): void {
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
      this.pendingGeneration = this.clears;
      this.overflowed = false;
      this.pendingEscOffset = -1;
      const scan = this.scanSequence(chunk, pos + 1, baseOffset);
      if (scan.kind === "pending") {
        this.appendToSequence(chunk.subarray(pos));
        break;
      }
      if (scan.kind === "cancelled") {
        const prefix = chunk.subarray(pos, scan.restartOffset);
        const terminator = cancellationTerminator(scan.cancelledState, false);
        this.commitInlineCancelledSequence(prefix, terminator);
        this.resetSequence();
        pos = scan.restartOffset;
        continue;
      }
      this.commitCompleteInlineSequence(chunk.subarray(pos, scan.end));
      this.resetSequence();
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
        this.pendingGeneration = this.clears;
      }
    }
    if (commitEnd > 0) this.pushGroundText(slice.subarray(0, commitEnd));
  }

  private scanSequence(chunk: Uint8Array, start: number, baseOffset: number): SequenceScanResult {
    for (let i = start; i < chunk.byteLength; i += 1) {
      if (this.state === "ground") return { kind: "ground", end: i };
      const currentState = this.state;
      const step = stepSequenceByte(currentState, chunk[i]!);
      if (step === "cancel_current") {
        return { kind: "cancelled", restartOffset: i, prependEsc: false, cancelledState: currentState };
      }
      if (step === "cancel_previous") {
        return i > 0
          ? { kind: "cancelled", restartOffset: i - 1, prependEsc: false, cancelledState: currentState }
          : { kind: "cancelled", restartOffset: 0, prependEsc: true, cancelledState: currentState };
      }
      if (step === "osc_esc" || step === "string_esc") {
        this.pendingEscOffset = baseOffset + i;
        this.pendingEscGeneration = this.clears;
      }
      this.state = step;
      if (this.state === "ground") return { kind: "ground", end: i + 1 };
    }
    return { kind: "pending" };
  }

  private resetSequence(): void {
    this.sequenceParts.length = 0;
    this.sequenceBytes = 0;
    this.overflowed = false;
    this.pendingEscOffset = -1;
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

  private finishSequence(suffix: Uint8Array, terminator?: Uint8Array): Uint8Array | null {
    const predatesClear = this.pendingGeneration < this.clears;
    const extraBytes = suffix.byteLength + (terminator?.byteLength ?? 0);
    if (this.overflowed || this.sequenceBytes + extraBytes > this.maxSequenceBytes) {
      this.resetSequence();
      return null;
    }
    if (suffix.byteLength > 0) {
      this.sequenceParts.push(suffix);
      this.sequenceBytes += suffix.byteLength;
    }
    if (terminator && terminator.byteLength > 0) {
      this.sequenceParts.push(terminator);
      this.sequenceBytes += terminator.byteLength;
    }
    const complete = concatBytes(this.sequenceParts, this.sequenceBytes);
    this.resetSequence();
    if (!predatesClear) this.pushRecord(complete);
    return complete;
  }

  private commitInlineCancelledSequence(prefix: Uint8Array, terminator: Uint8Array): void {
    const totalLength = prefix.byteLength + terminator.byteLength;
    if (prefix.byteLength === 0 || totalLength > this.maxSequenceBytes) return;
    this.pushRecord(concatBytes([prefix, terminator], totalLength));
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
