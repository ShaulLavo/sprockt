// Ground-aligned terminal replay ring with a bounded ECMA-48 sequence-boundary tracker.
// Ensures late-attaching views (live, exited, or boot-failed) always start and end replay at a
// known ECMA-48 Ground boundary, never replaying introducer-less fragments of evicted or oversized
// escape sequences.

export const MAX_REPLAY_BYTES = 256 * 1024;
export const MAX_SEQUENCE_BUFFER_BYTES = 64 * 1024;
const MAX_GROUND_CHUNK_BYTES = 4 * 1024;

type ParserState = "ground" | "escape" | "csi" | "osc" | "osc_esc" | "string" | "string_esc";

export interface ReplayGroundTransition {
  /**
   * The complete buffered sequence (`<= 64 KiB`) that returned the parser to `Ground`, or `null`
   * when an oversized (`> 64 KiB`) sequence was dropped.
   */
  readonly completedSequence: Uint8Array | null;
  /** Remaining bytes from the incoming chunk starting strictly at `Ground`. */
  readonly postBoundary: Uint8Array;
}

export interface ReplayRingFeedResult {
  /**
   * Present when the feed began mid-sequence (`state !== "ground"`) and crossed back into `Ground`
   * during this chunk. Callers with views in `awaitingSequenceGround` deliver `completedSequence`
   * (with `sendReply: null`) before forwarding `postBoundary` as normal live output.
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

function stepEscapeState(byte: number): ParserState {
  if (byte === 0x18 || byte === 0x1a) return "ground";
  if (byte === 0x1b) return "escape";
  if (byte < 0x20 || byte === 0x7f) return "escape";
  if (byte >= 0x20 && byte <= 0x2f) return "escape";
  if (byte === 0x5b) return "csi"; // [
  if (byte === 0x5d) return "osc"; // ]
  if (byte === 0x50 || byte === 0x58 || byte === 0x5e || byte === 0x5f) return "string"; // P X ^ _
  if (byte >= 0x30 && byte <= 0x7e) return "ground";
  return "ground";
}

function stepParserState(state: ParserState, byte: number): ParserState {
  if (state === "ground") return byte === 0x1b ? "escape" : "ground";
  if (state === "escape") return stepEscapeState(byte);
  if (state === "csi") {
    if (byte === 0x18 || byte === 0x1a) return "ground";
    if (byte === 0x1b) return "escape";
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
    return stepEscapeState(byte);
  }
  if (state === "string") {
    if (byte === 0x18 || byte === 0x1a) return "ground";
    if (byte === 0x1b) return "string_esc";
    return "string";
  }
  // string_esc
  if (byte === 0x5c) return "ground"; // ST: ESC \
  return stepEscapeState(byte);
}

export class TerminalReplayRing {
  private readonly maxReplayBytes: number;
  private readonly maxSequenceBytes: number;
  private readonly records: Uint8Array[] = [];
  private recordHead = 0;
  private totalReplayBytes = 0;
  private state: ParserState = "ground";
  private sequenceParts: Uint8Array[] = [];
  private sequenceBytes = 0;
  private overflowed = false;

  constructor(maxReplayBytes = MAX_REPLAY_BYTES, maxSequenceBytes = MAX_SEQUENCE_BUFFER_BYTES) {
    this.maxReplayBytes = maxReplayBytes;
    this.maxSequenceBytes = maxSequenceBytes;
  }

  get inGround(): boolean {
    return this.state === "ground";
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
    return this.records.slice(this.recordHead);
  }

  clear(): void {
    this.records.length = 0;
    this.recordHead = 0;
    this.totalReplayBytes = 0;
  }

  feed(chunk: Uint8Array): ReplayRingFeedResult {
    if (chunk.byteLength === 0) return { groundTransition: null };

    let pos = 0;
    let groundTransition: ReplayGroundTransition | null = null;

    if (this.state !== "ground") {
      const end = this.advanceUntilGround(chunk, 0);
      if (end < 0) {
        this.appendToSequence(chunk);
        return { groundTransition: null };
      }
      const suffix = chunk.subarray(0, end);
      const completedSequence = this.finishSequence(suffix);
      const postBoundary = chunk.subarray(end);
      groundTransition = { completedSequence, postBoundary };
      pos = end;
    }

    this.feedFromGround(chunk, pos);
    return { groundTransition };
  }

  private feedFromGround(chunk: Uint8Array, start: number): void {
    let pos = start;
    while (pos < chunk.byteLength) {
      const escIdx = chunk.indexOf(0x1b, pos);
      const textEnd = escIdx < 0 ? chunk.byteLength : escIdx;
      if (textEnd > pos) {
        this.pushGroundText(chunk.subarray(pos, textEnd));
        pos = textEnd;
      }
      if (pos >= chunk.byteLength) break;
      this.state = "escape";
      this.overflowed = false;
      const seqEnd = this.advanceUntilGround(chunk, pos + 1);
      if (seqEnd < 0) {
        this.appendToSequence(chunk.subarray(pos));
        break;
      }
      this.commitCompleteInlineSequence(chunk.subarray(pos, seqEnd));
      pos = seqEnd;
    }
  }

  private advanceUntilGround(chunk: Uint8Array, start: number): number {
    for (let i = start; i < chunk.byteLength; i += 1) {
      this.state = stepParserState(this.state, chunk[i]!);
      if (this.state === "ground") return i + 1;
    }
    return -1;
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
      this.sequenceParts.length = 0;
      this.sequenceBytes = 0;
      this.overflowed = false;
      return null;
    }
    if (suffix.byteLength > 0) {
      this.sequenceParts.push(suffix);
      this.sequenceBytes += suffix.byteLength;
    }
    const complete = concatBytes(this.sequenceParts, this.sequenceBytes);
    this.sequenceParts.length = 0;
    this.sequenceBytes = 0;
    this.overflowed = false;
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
      const end = Math.min(offset + MAX_GROUND_CHUNK_BYTES, slice.byteLength);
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
      this.recordHead += 1;
      this.totalReplayBytes -= dropped.byteLength;
    }
    if (this.recordHead > 64 && this.recordHead * 2 >= this.records.length) {
      this.records.splice(0, this.recordHead);
      this.recordHead = 0;
    }
  }
}
