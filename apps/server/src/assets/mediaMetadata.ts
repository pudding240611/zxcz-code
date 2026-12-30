import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const SUPPORTED_MEDIA_MIME_TYPES = new Set([
  "audio/mp3",
  "audio/mpeg",
  "audio/wav",
  "audio/x-wav",
  "audio/flac",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "video/mp4",
  "video/quicktime",
]);

const SUPPORTED_MEDIA_EXTENSIONS = new Set([".mp3", ".wav", ".flac", ".m4a", ".mp4", ".mov"]);

const ISOBMFF_AV_BRANDS = new Set([
  "isom",
  "iso2",
  "iso3",
  "iso4",
  "iso5",
  "iso6",
  "mp41",
  "mp42",
  "M4A ",
  "M4B ",
  "M4V ",
  "qt  ",
  "avc1",
  "dash",
]);

const ISOBMFF_NEUTRALIZE_BOXES = new Set(["udta", "meta", "uuid", "free", "skip", "junk"]);
const WAV_ALLOWED_CHUNKS = new Set(["fmt ", "data", "fact"]);

export class MediaMetadataStripError extends Schema.TaggedError<MediaMetadataStripError>()(
  "MediaMetadataStripError",
  {
    reason: Schema.Literals(["unsupported_format", "invalid_media_structure"]),
    format: Schema.NullOr(Schema.String),
  },
) {
  override get message(): string {
    return this.reason === "unsupported_format"
      ? "Media metadata could not be stripped because the media format is unsupported."
      : "Media metadata could not be stripped because the media structure is invalid.";
  }
}

function normalizeMime(mimeType: string): string {
  return mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

export function canSafelyStripMediaMime(mimeType: string): boolean {
  return SUPPORTED_MEDIA_MIME_TYPES.has(normalizeMime(mimeType));
}

function isIsobmffAvHeader(bytes: Buffer): boolean {
  if (bytes.length < 12 || bytes.toString("latin1", 4, 8) !== "ftyp") return false;
  const majorBrand = bytes.toString("latin1", 8, 12);
  if (ISOBMFF_AV_BRANDS.has(majorBrand)) return true;
  const ftypSize = bytes.readUInt32BE(0);
  const scanEnd = ftypSize >= 16 ? Math.min(ftypSize, bytes.length) : bytes.length;
  for (let offset = 16; offset + 4 <= scanEnd; offset += 4) {
    if (ISOBMFF_AV_BRANDS.has(bytes.toString("latin1", offset, offset + 4))) return true;
  }
  return false;
}

function detectMediaFormat(
  bytes: Buffer,
  mimeType: string,
  extension: string,
): "mp3" | "wav" | "flac" | "isobmff" | null {
  if (
    bytes.length >= 12 &&
    bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.toString("latin1", 8, 12) === "WAVE"
  ) {
    return "wav";
  }
  if (bytes.length >= 4 && bytes.toString("latin1", 0, 4) === "fLaC") {
    return "flac";
  }
  if (isIsobmffAvHeader(bytes)) {
    return "isobmff";
  }
  if (
    (bytes.length >= 3 && bytes.toString("latin1", 0, 3) === "ID3") ||
    (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)
  ) {
    return "mp3";
  }
  const normalizedMime = normalizeMime(mimeType);
  const normalizedExt = extension.toLowerCase();
  if (normalizedMime === "audio/mpeg" || normalizedMime === "audio/mp3" || normalizedExt === ".mp3")
    return "mp3";
  if (
    normalizedMime === "audio/wav" ||
    normalizedMime === "audio/x-wav" ||
    normalizedExt === ".wav"
  )
    return "wav";
  if (normalizedMime === "audio/flac" || normalizedExt === ".flac") return "flac";
  if (
    normalizedMime === "audio/mp4" ||
    normalizedMime === "audio/m4a" ||
    normalizedMime === "audio/x-m4a" ||
    normalizedMime === "video/mp4" ||
    normalizedMime === "video/quicktime" ||
    normalizedExt === ".m4a" ||
    normalizedExt === ".mp4" ||
    normalizedExt === ".mov"
  ) {
    return "isobmff";
  }
  return null;
}

export function mayHaveMediaMetadata(
  header: Uint8Array,
  mimeType: string,
  extension: string,
): boolean {
  const bytes = Buffer.from(header.buffer, header.byteOffset, header.byteLength);
  const normalizedMime = normalizeMime(mimeType);
  const normalizedExt = extension.toLowerCase();
  if (normalizedMime.startsWith("audio/") || normalizedMime.startsWith("video/")) {
    return true;
  }
  if (SUPPORTED_MEDIA_EXTENSIONS.has(normalizedExt)) {
    return true;
  }
  return detectMediaFormat(bytes, normalizedMime, normalizedExt) !== null;
}

function stripMp3(bytes: Buffer): Buffer | null {
  let start = 0;
  let end = bytes.length;

  // Strip one or more leading ID3v2 tags.
  while (start + 10 <= end && bytes.toString("latin1", start, start + 3) === "ID3") {
    const flags = bytes[start + 5]!;
    const b0 = bytes[start + 6]!;
    const b1 = bytes[start + 7]!;
    const b2 = bytes[start + 8]!;
    const b3 = bytes[start + 9]!;
    if ((b0 | b1 | b2 | b3) & 0x80) return null;
    const tagSize = (b0 << 21) | (b1 << 14) | (b2 << 7) | b3;
    const footerSize = (flags & 0x10) !== 0 ? 10 : 0;
    const nextStart = start + 10 + tagSize + footerSize;
    if (nextStart > end) return null;
    start = nextStart;
  }

  // Strip trailing ID3v1 tag (128 bytes starting with "TAG").
  if (end - start >= 128 && bytes.toString("latin1", end - 128, end - 125) === "TAG") {
    end -= 128;
  }

  // Strip trailing APEv2 tag if present.
  if (end - start >= 32 && bytes.toString("latin1", end - 32, end - 24) === "APETAGEX") {
    const apeSize = bytes.readUInt32LE(end - 20);
    const apeFlags = bytes.readUInt32LE(end - 12);
    const hasHeader = (apeFlags & 0x80000000) !== 0;
    const totalApe = apeSize + (hasHeader ? 32 : 0);
    if (totalApe <= end - start) {
      end -= totalApe;
    }
  }

  if (start >= end) return null;
  return Buffer.from(bytes.subarray(start, end));
}

function stripWav(bytes: Buffer): Buffer | null {
  if (
    bytes.length < 12 ||
    bytes.toString("latin1", 0, 4) !== "RIFF" ||
    bytes.toString("latin1", 8, 12) !== "WAVE"
  ) {
    return null;
  }
  const riffSize = bytes.readUInt32LE(4);
  const riffEnd = Math.min(8 + riffSize, bytes.length);
  if (riffEnd < 12) return null;

  const keptChunks: Array<Buffer> = [];
  let sawFmt = false;
  let sawData = false;

  for (let offset = 12; offset < riffEnd;) {
    if (offset + 8 > riffEnd) return null;
    const id = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const paddedSize = size + (size % 2);
    const end = offset + 8 + paddedSize;
    if (end > riffEnd) return null;
    if (WAV_ALLOWED_CHUNKS.has(id)) {
      if (id === "fmt ") sawFmt = true;
      if (id === "data") sawData = true;
      keptChunks.push(bytes.subarray(offset, end));
    }
    offset = end;
  }

  if (!sawFmt || !sawData) return null;
  const body = Buffer.concat(keptChunks);
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(4 + body.length, 4);
  header.write("WAVE", 8, "latin1");
  return Buffer.concat([header, body]);
}

function stripFlac(bytes: Buffer): Buffer | null {
  if (bytes.length < 8 || bytes.toString("latin1", 0, 4) !== "fLaC") return null;

  const keptBlocks: Array<{ readonly type: number; readonly payload: Buffer }> = [];
  let offset = 4;
  let sawLast = false;

  while (offset + 4 <= bytes.length) {
    const headerByte = bytes[offset]!;
    const isLast = (headerByte & 0x80) !== 0;
    const blockType = headerByte & 0x7f;
    const length = (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!;
    const end = offset + 4 + length;
    if (end > bytes.length) return null;

    // Strip VORBIS_COMMENT (4), PICTURE (6), APPLICATION (2).
    if (blockType !== 4 && blockType !== 6 && blockType !== 2) {
      keptBlocks.push({ type: blockType, payload: bytes.subarray(offset + 4, end) });
    }
    offset = end;
    if (isLast) {
      sawLast = true;
      break;
    }
  }

  if (!sawLast || keptBlocks.length === 0) return null;
  const parts: Array<Buffer> = [Buffer.from("fLaC", "latin1")];
  for (let i = 0; i < keptBlocks.length; i++) {
    const block = keptBlocks[i]!;
    const isLast = i === keptBlocks.length - 1;
    const header = Buffer.alloc(4);
    header[0] = block.type | (isLast ? 0x80 : 0);
    header[1] = (block.payload.length >>> 16) & 0xff;
    header[2] = (block.payload.length >>> 8) & 0xff;
    header[3] = block.payload.length & 0xff;
    parts.push(header, block.payload);
  }
  parts.push(bytes.subarray(offset));
  return Buffer.concat(parts);
}

interface IsoBox {
  readonly type: string;
  readonly start: number;
  readonly bodyStart: number;
  readonly end: number;
}

function readIsoBox(bytes: Buffer, offset: number, limit: number): IsoBox | null {
  if (offset + 8 > limit) return null;
  const rawSize = bytes.readUInt32BE(offset);
  const type = bytes.toString("latin1", offset + 4, offset + 8);
  let headerSize = 8;
  let size: number;
  if (rawSize === 1) {
    if (offset + 16 > limit) return null;
    const large = bytes.readBigUInt64BE(offset + 8);
    if (large > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    headerSize = 16;
    size = Number(large);
  } else if (rawSize === 0) {
    size = limit - offset;
  } else {
    size = rawSize;
  }
  if (size < headerSize || offset + size > limit) return null;
  return { type, start: offset, bodyStart: offset + headerSize, end: offset + size };
}

function neutralizeIsoBoxesInContainer(
  out: Buffer,
  start: number,
  end: number,
  depth: number,
): boolean {
  if (depth > 8) return false;
  for (let pos = start; pos < end;) {
    const box = readIsoBox(out, pos, end);
    if (box === null) return false;
    if (ISOBMFF_NEUTRALIZE_BOXES.has(box.type)) {
      // Neutralize to `free` in place so stco/co64 chunk offsets remain valid.
      out.write("free", box.start + 4, "latin1");
      out.fill(0, box.bodyStart, box.end);
    } else if (box.type === "moov" || box.type === "trak" || box.type === "mdia") {
      if (!neutralizeIsoBoxesInContainer(out, box.bodyStart, box.end, depth + 1)) {
        return false;
      }
    }
    pos = box.end;
  }
  return true;
}

function stripIsobmffAv(bytes: Buffer): Buffer | null {
  if (!isIsobmffAvHeader(bytes)) return null;
  const out = Buffer.from(bytes);
  if (!neutralizeIsoBoxesInContainer(out, 0, out.length, 0)) {
    return null;
  }
  return out;
}

export const stripMediaMetadata = Effect.fn("MediaMetadata.strip")(function* (
  input: Uint8Array,
  options: { readonly mimeType: string; readonly extension: string },
) {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const format = detectMediaFormat(bytes, options.mimeType, options.extension);
  if (format === null) {
    return yield* new MediaMetadataStripError({
      reason: "unsupported_format",
      format: normalizeMime(options.mimeType) || options.extension || null,
    });
  }

  let stripped: Buffer | null = null;
  switch (format) {
    case "mp3":
      stripped = stripMp3(bytes);
      break;
    case "wav":
      stripped = stripWav(bytes);
      break;
    case "flac":
      stripped = stripFlac(bytes);
      break;
    case "isobmff":
      stripped = stripIsobmffAv(bytes);
      break;
  }

  if (stripped === null) {
    return yield* new MediaMetadataStripError({
      reason: "invalid_media_structure",
      format,
    });
  }
  return new Uint8Array(stripped.buffer, stripped.byteOffset, stripped.byteLength);
});
