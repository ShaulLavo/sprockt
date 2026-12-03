export const textEncoder = new TextEncoder();
// `ignoreBOM` keeps a leading byte order mark in the string, so decoding and re-encoding
// gives back the same bytes. Callers that parse the text strip it themselves.
const strictDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Decodes UTF-8 byte for byte (a BOM stays as U+FEFF), or `undefined` when the bytes are not valid UTF-8. */
export function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return strictDecoder.decode(bytes);
  } catch {
    return undefined;
  }
}

function concatBytes(parts: readonly Uint8Array[], total: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export class ByteLimitError extends Error {
  constructor(readonly limit: number) {
    super(`stream is larger than ${limit} bytes`);
  }
}

/** Reads a whole stream, throwing `ByteLimitError` as soon as it passes `limit` bytes. */
async function readAllBytes(
  stream: ReadableStream<Uint8Array>,
  limit = Number.POSITIVE_INFINITY,
): Promise<Uint8Array<ArrayBuffer>> {
  const parts: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  try {
    // Chunks arrive one after another; there is nothing to run in parallel.
    // oxlint-disable-next-line no-await-in-loop
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      total += next.value.byteLength;
      if (total > limit) throw new ByteLimitError(limit);
      parts.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return concatBytes(parts, total);
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

/** A narrow `fetch` signature that test doubles and Worker `fetch` both satisfy. */
export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export const defaultFetch: Fetch = (input, init) => fetch(input, init);

type ByteTransform = ReadableWritablePair<Uint8Array<ArrayBuffer>, Uint8Array>;

// The DOM typings declare the writable side as `BufferSource`, which TypeScript will not
// accept for a `ReadableStream<Uint8Array>`; the runtime takes any Uint8Array.
function compressionStream(format: CompressionFormat): ByteTransform {
  return new CompressionStream(format) as unknown as ByteTransform;
}

export function decompressionStream(format: CompressionFormat): ByteTransform {
  return new DecompressionStream(format) as unknown as ByteTransform;
}

export function compressBytes(
  bytes: Uint8Array,
  format: CompressionFormat,
): Promise<Uint8Array<ArrayBuffer>> {
  return readAllBytes(streamOf(bytes).pipeThrough(compressionStream(format)));
}

export async function decompressBytes(
  bytes: Uint8Array,
  format: CompressionFormat,
  limit?: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const stream = streamOf(bytes).pipeThrough(decompressionStream(format));
  return readAllBytes(stream, limit);
}
