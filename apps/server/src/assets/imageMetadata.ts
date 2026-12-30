// @effect-diagnostics nodeBuiltinImport:off -- PNG checksums use Node's native CRC32.
import * as NodeZlib from "node:zlib";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { SAFE_IMAGE_FILE_EXTENSIONS } from "../imageMime.ts";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EXIF_SIGNATURE = Buffer.from("Exif\0\0");
const EXIF_ORIENTATION_TAG = 0x0112;
const PNG_ALLOWED_CHUNKS = new Set([
  "IHDR",
  "PLTE",
  "IDAT",
  "IEND",
  "tRNS",
  "gAMA",
  "cHRM",
  "sRGB",
  "cICP",
  "mDCV",
  "cLLI",
  "sBIT",
  "bKGD",
  "hIST",
  "acTL",
  "fcTL",
  "fdAT",
]);
const PNG_SRGB_CHUNK = (() => {
  const chunk = Buffer.alloc(13);
  chunk.writeUInt32BE(1, 0);
  chunk.write("sRGB", 4);
  chunk[8] = 0; // Perceptual rendering intent
  chunk.writeUInt32BE(NodeZlib.crc32(chunk.subarray(4, 9)), 9);
  return chunk;
})();
const WEBP_ALLOWED_CHUNKS = new Set(["VP8 ", "VP8L", "VP8X", "ALPH", "ANIM", "ANMF"]);
const HEIF_BRANDS = new Set([
  "avif",
  "avis",
  "heic",
  "heix",
  "hevc",
  "hevx",
  "heim",
  "heis",
  "hevm",
  "hevs",
  "mif1",
  "msf1",
]);
const ISOBMFF_METADATA_ITEM_TYPES = new Set(["Exif", "mime", "uri "]);
const ISOBMFF_ALLOWED_TOP_LEVEL_BOXES = new Set([
  "ftyp",
  "meta",
  "mdat",
  "free",
  "skip",
  "uuid",
  "jumb",
]);
const ISOBMFF_ALLOWED_META_BOXES = new Set([
  "hdlr",
  "pitm",
  "iloc",
  "iinf",
  "iref",
  "iprp",
  "idat",
  "grpl",
  "dinf",
  "free",
  "skip",
  "uuid",
  "jumb",
  "xml ",
  "bxml",
]);
const ISOBMFF_NEUTRALIZE_TO_FREE_BOXES = new Set(["uuid", "jumb", "xml ", "bxml"]);
export const IMAGE_METADATA_SIGNATURE_BYTES = 12;

export class ImageMetadataStripError extends Schema.TaggedError<ImageMetadataStripError>()(
  "ImageMetadataStripError",
  {
    reason: Schema.Literals(["unsupported_format", "invalid_image_structure"]),
    format: Schema.NullOr(Schema.String),
  },
) {
  override get message(): string {
    return this.reason === "unsupported_format"
      ? "Image metadata could not be stripped because the image format is unsupported."
      : "Image metadata could not be stripped because the image structure is invalid.";
  }
}

function startsWith(bytes: Buffer, prefix: Buffer, offset = 0) {
  return bytes.subarray(offset, offset + prefix.length).equals(prefix);
}

function hasTiffHeader(bytes: Buffer) {
  if (bytes.length < 4) return false;
  return (
    (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
    (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)
  );
}

function hasHeifHeader(bytes: Buffer) {
  if (bytes.length < 12 || bytes.toString("latin1", 4, 8) !== "ftyp") return false;
  if (HEIF_BRANDS.has(bytes.toString("latin1", 8, 12))) return true;
  const ftypSize = bytes.readUInt32BE(0);
  const scanEnd = ftypSize >= 16 ? Math.min(ftypSize, bytes.length) : bytes.length;
  for (let offset = 16; offset + 4 <= scanEnd; offset += 4) {
    if (HEIF_BRANDS.has(bytes.toString("latin1", offset, offset + 4))) return true;
  }
  return false;
}

function imageFormat(bytes: Buffer) {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "jpeg";
  if (startsWith(bytes, PNG_SIGNATURE)) return "png";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP")
    return "webp";
  const gif = bytes.toString("latin1", 0, 6);
  if (gif === "GIF87a" || gif === "GIF89a") return "gif";
  if (hasHeifHeader(bytes)) return "isobmff";
  return null;
}

export function mayHaveImageMetadata(header: Uint8Array, mimeType: string, extension: string) {
  const bytes = Buffer.from(header.buffer, header.byteOffset, header.byteLength);
  if (imageFormat(bytes) !== null || hasTiffHeader(bytes)) {
    return true;
  }
  const normalizedMime = mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (normalizedMime === "image/svg+xml") {
    return false;
  }
  if (normalizedMime.startsWith("image/")) {
    return true;
  }
  return extension !== ".svg" && SAFE_IMAGE_FILE_EXTENSIONS.has(extension);
}

class ImageEdits {
  private readonly input: Buffer;
  private output: Buffer | undefined;
  private copiedThrough = 0;
  private written = 0;

  constructor(input: Buffer) {
    this.input = input;
  }

  private ensureCapacity(required: number) {
    if (!this.output) {
      this.output = Buffer.allocUnsafe(Math.max(this.input.length, required));
      return;
    }
    if (required <= this.output.length) return;
    const grown = Buffer.allocUnsafe(Math.max(required, this.output.length * 2));
    this.output.copy(grown, 0, 0, this.written);
    this.output = grown;
  }

  replace(start: number, end: number, replacement?: Buffer) {
    if (replacement?.equals(this.input.subarray(start, end))) return;
    const prefixLen = start - this.copiedThrough;
    const replLen = replacement?.length ?? 0;
    this.ensureCapacity(this.written + prefixLen + replLen);
    this.written += this.input.copy(this.output!, this.written, this.copiedThrough, start);
    if (replacement) this.written += replacement.copy(this.output!, this.written);
    this.copiedThrough = end;
  }

  finish(end = this.input.length) {
    if (!this.output) return this.input.subarray(0, end);
    const tailLen = end - this.copiedThrough;
    this.ensureCapacity(this.written + tailLen);
    this.written += this.input.copy(this.output, this.written, this.copiedThrough, end);
    return this.output.subarray(0, this.written);
  }
}

function readOrientation(tiff: Buffer): number | undefined {
  if (tiff.length < 14) return;
  const order = tiff.readUInt16BE(0);
  if (order !== 0x4949 && order !== 0x4d4d) return;
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const littleEndian = order === 0x4949;
  if (view.getUint16(2, littleEndian) !== 42) return;
  const ifd = view.getUint32(4, littleEndian);
  if (ifd < 8 || ifd + 6 > tiff.length) return;
  const count = view.getUint16(ifd, littleEndian);
  if (ifd + 6 + count * 12 > tiff.length) return;
  for (let index = 0; index < count; index++) {
    const entry = ifd + 2 + index * 12;
    if (
      view.getUint16(entry, littleEndian) === EXIF_ORIENTATION_TAG &&
      view.getUint16(entry + 2, littleEndian) === 3 &&
      view.getUint32(entry + 4, littleEndian) === 1
    ) {
      const orientation = view.getUint16(entry + 8, littleEndian);
      if (orientation >= 1 && orientation <= 8) return orientation;
    }
  }
}

function orientationTiff(orientation: number) {
  const tiff = Buffer.alloc(26);
  tiff.write("II");
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(EXIF_ORIENTATION_TAG, 10);
  tiff.writeUInt16LE(3, 12);
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt16LE(orientation, 18);
  return tiff;
}

export function stripJpeg(bytes: Buffer) {
  const edits = new ImageEdits(bytes);
  let offset = 2;
  let inScan = false;
  let sawScan = false;
  let orientation: number | undefined;
  while (offset < bytes.length) {
    const start = inScan ? bytes.indexOf(0xff, offset) : offset;
    if (start < 0 || bytes[start] !== 0xff) return null;
    offset = start + 1;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (inScan && (marker === 0 || (marker !== undefined && marker >= 0xd0 && marker <= 0xd7)))
      continue;
    if (marker === 0xd9) return sawScan ? edits.finish(offset) : null;
    if (marker === 0x01) continue;
    if (marker === undefined || marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd8)) return null;
    if (offset + 2 > bytes.length) return null;
    const length = bytes.readUInt16BE(offset);
    const end = offset + length;
    if (length < 2 || end > bytes.length) return null;
    const payload = bytes.subarray(offset + 2, end);
    if (marker === 0xe1 && startsWith(payload, EXIF_SIGNATURE)) {
      const found = readOrientation(payload.subarray(EXIF_SIGNATURE.length));
      const keepOrientation = orientation === undefined && found !== undefined && found > 1;
      orientation ??= found;
      edits.replace(
        start,
        end,
        keepOrientation
          ? Buffer.concat([
              Buffer.from([0xff, 0xe1, 0, 34]),
              EXIF_SIGNATURE,
              orientationTiff(found),
            ])
          : undefined,
      );
    } else if (marker === 0xe0 && payload.toString("latin1", 0, 5) === "JFIF\0") {
      if (payload.length < 14) return null;
      if (payload.length > 14 || payload[12] !== 0 || payload[13] !== 0) {
        const jfif = Buffer.from([0xff, 0xe0, 0, 16, ...payload.subarray(0, 12), 0, 0]);
        edits.replace(start, end, jfif);
      }
    } else if (
      marker === 0xfe ||
      (marker >= 0xe0 &&
        marker <= 0xef &&
        !(marker === 0xee && payload.length === 12 && payload.toString("latin1", 0, 5) === "Adobe"))
    ) {
      edits.replace(start, end);
    }
    inScan = marker === 0xda || (inScan && marker === 0xdc);
    sawScan ||= inScan;
    offset = end;
  }
  return null;
}

function pngOrientationChunk(orientation: number) {
  const tiff = orientationTiff(orientation);
  const chunk = Buffer.alloc(tiff.length + 12);
  chunk.writeUInt32BE(tiff.length);
  chunk.write("eXIf", 4);
  tiff.copy(chunk, 8);
  chunk.writeUInt32BE(NodeZlib.crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

function stripPng(bytes: Buffer) {
  const edits = new ImageEdits(bytes);
  let sawData = false;
  let sawSrgb = false;
  let orientation: number | undefined;
  for (let offset = PNG_SIGNATURE.length; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) return null;
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (offset === PNG_SIGNATURE.length && (type !== "IHDR" || length !== 13)) return null;
    if (NodeZlib.crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4))
      return null;
    if (type === "IEND") return sawData && length === 0 ? edits.finish(end) : null;
    if (type === "IDAT") sawData = true;
    if (type === "sRGB") sawSrgb = true;
    if (type === "eXIf") {
      const found = readOrientation(bytes.subarray(offset + 8, end - 4));
      edits.replace(
        offset,
        end,
        orientation === undefined && found !== undefined && found > 1
          ? pngOrientationChunk(found)
          : undefined,
      );
      orientation ??= found;
    } else if (type === "iCCP") {
      // Fold display/custom ICC profiles into standard sRGB (or drop if sRGB already present).
      edits.replace(offset, end, sawSrgb ? undefined : PNG_SRGB_CHUNK);
      sawSrgb = true;
    } else if (type === "pHYs") {
      // Strip square Retina DPI fingerprints (xPpu === yPpu); keep non-square pixel aspect ratios.
      if (length !== 9) {
        edits.replace(offset, end);
      } else {
        const xPpu = bytes.readUInt32BE(offset + 8);
        const yPpu = bytes.readUInt32BE(offset + 12);
        if (xPpu === yPpu) {
          edits.replace(offset, end);
        }
      }
    } else if (!PNG_ALLOWED_CHUNKS.has(type)) {
      edits.replace(offset, end);
    }
    offset = end;
  }
  return null;
}

const WEBP_ICCP_FLAG = 0x20;
const WEBP_EXIF_FLAG = 0x08;
const WEBP_XMP_FLAG = 0x04;

function webpOrientationChunk(orientation: number, hasExifSignature: boolean) {
  const tiff = orientationTiff(orientation);
  const payload = hasExifSignature ? Buffer.concat([EXIF_SIGNATURE, tiff]) : tiff;
  const header = Buffer.alloc(8);
  header.write("EXIF");
  header.writeUInt32LE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function stripWebp(bytes: Buffer) {
  if (bytes.length < 12) return null;
  const riffSize = bytes.readUInt32LE(4);
  const riffEnd = 8 + riffSize;
  if (riffSize < 4 || riffEnd > bytes.length) return null;
  const edits = new ImageEdits(bytes);
  let hasExtendedHeader = false;
  let sawImage = false;
  let orientation: number | undefined;
  for (let offset = 12; offset < riffEnd;) {
    if (offset + 8 > riffEnd) return null;
    const type = bytes.toString("latin1", offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const end = offset + 8 + length + (length % 2);
    if (end > riffEnd) return null;
    if (type === "VP8X") {
      if (offset !== 12 || length !== 10) return null;
      hasExtendedHeader = true;
    }
    if (type === "VP8 " || type === "VP8L" || type === "ANMF") sawImage = true;
    if (type === "EXIF") {
      const payload = bytes.subarray(offset + 8, offset + 8 + length);
      const hasSignature = startsWith(payload, EXIF_SIGNATURE);
      const found = readOrientation(
        hasSignature ? payload.subarray(EXIF_SIGNATURE.length) : payload,
      );
      edits.replace(
        offset,
        end,
        orientation === undefined && found !== undefined && found > 1 && hasExtendedHeader
          ? webpOrientationChunk(found, hasSignature)
          : undefined,
      );
      orientation ??= found;
    } else if (!WEBP_ALLOWED_CHUNKS.has(type)) {
      edits.replace(offset, end);
    }
    offset = end;
  }
  if (!sawImage) return null;
  const stripped = edits.finish(riffEnd);
  const flags = hasExtendedHeader ? bytes[20]! : 0;
  const keptFlags =
    (flags & ~(WEBP_EXIF_FLAG | WEBP_XMP_FLAG | WEBP_ICCP_FLAG)) |
    (hasExtendedHeader && orientation !== undefined && orientation > 1 ? WEBP_EXIF_FLAG : 0);
  if (stripped.length === riffEnd && keptFlags === flags) return stripped;
  const output = stripped.buffer === bytes.buffer ? Buffer.from(stripped) : stripped;
  output.writeUInt32LE(output.length - 8, 4);
  if (hasExtendedHeader) output[20] = keptFlags;
  return output;
}

function gifColorTableBytes(flags: number) {
  return (flags & 0x80) === 0 ? 0 : 3 * (2 << (flags & 7));
}

function skipGifSubBlocks(bytes: Buffer, offset: number) {
  while (offset < bytes.length) {
    const length = bytes[offset++]!;
    if (length === 0) return offset;
    offset += length;
  }
  return -1;
}

function stripGif(bytes: Buffer) {
  if (bytes.length < 13) return null;
  const edits = new ImageEdits(bytes);
  let sawImage = false;
  let offset = 13 + gifColorTableBytes(bytes[10]!);
  while (offset < bytes.length) {
    const start = offset;
    const introducer = bytes[offset++];
    if (introducer === 0x3b) return sawImage ? edits.finish(offset) : null;
    if (introducer === 0x2c) {
      if (offset + 9 >= bytes.length) return null;
      offset += 10 + gifColorTableBytes(bytes[offset + 8]!);
      sawImage = true;
    } else if (introducer === 0x21) {
      offset++;
    } else {
      return null;
    }
    const end = skipGifSubBlocks(bytes, offset);
    if (end < 0) return null;
    if (introducer === 0x21) {
      const label = bytes[start + 1];
      const application = bytes.toString("latin1", offset + 1, offset + 12);
      const isLoopControl =
        (application === "NETSCAPE2.0" || application === "ANIMEXTS1.0") &&
        bytes[offset] === 11 &&
        bytes[offset + 12] === 3 &&
        bytes[offset + 13] === 1 &&
        end === offset + 17;
      if (label === 0x01 || label === 0xfe || (label === 0xff && !isLoopControl))
        edits.replace(start, end);
    }
    offset = end;
  }
  return null;
}

interface IsoBox {
  readonly type: string;
  readonly start: number;
  readonly headerSize: number;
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
  if (type === "uuid" && size < headerSize + 16) return null;
  return { type, start: offset, headerSize, bodyStart: offset + headerSize, end: offset + size };
}

function readIsoUInt(
  bytes: Buffer,
  offset: number,
  size: number,
  limit = bytes.length,
): number | null {
  if (size === 0) return 0;
  if (offset + size > limit) return null;
  if (size === 2) return bytes.readUInt16BE(offset);
  if (size === 4) return bytes.readUInt32BE(offset);
  if (size === 8) {
    const value = bytes.readBigUInt64BE(offset);
    return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
  }
  return null;
}

interface ByteRange {
  readonly start: number;
  readonly end: number;
}

function mergeSortedRanges(ranges: ReadonlyArray<ByteRange>): Array<ByteRange> {
  if (ranges.length <= 1) return [...ranges];
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<ByteRange> = [sorted[0]!];
  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i]!;
    const prev = merged[merged.length - 1]!;
    if (next.start <= prev.end) {
      if (next.end > prev.end) {
        merged[merged.length - 1] = { start: prev.start, end: next.end };
      }
    } else {
      merged.push(next);
    }
  }
  return merged;
}

function rangesOverlap(
  sortedA: ReadonlyArray<ByteRange>,
  sortedB: ReadonlyArray<ByteRange>,
): boolean {
  let i = 0;
  let j = 0;
  while (i < sortedA.length && j < sortedB.length) {
    const a = sortedA[i]!;
    const b = sortedB[j]!;
    if (a.start < b.end && b.start < a.end) return true;
    if (a.end <= b.start) i += 1;
    else j += 1;
  }
  return false;
}

function isWithinSortedRanges(
  sortedRanges: ReadonlyArray<ByteRange>,
  start: number,
  end: number,
): boolean {
  let lo = 0;
  let hi = sortedRanges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const range = sortedRanges[mid]!;
    if (start < range.start) {
      hi = mid - 1;
    } else if (start >= range.end) {
      lo = mid + 1;
    } else {
      return end <= range.end;
    }
  }
  return false;
}

function isValidIsoFieldSize(size: number): boolean {
  return size === 0 || size === 4 || size === 8;
}

function hasNonZeroByte(bytes: Buffer, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (bytes[i] !== 0) return true;
  }
  return false;
}

function stripIsobmff(bytes: Buffer) {
  const ftyp = readIsoBox(bytes, 0, bytes.length);
  if (ftyp === null || ftyp.type !== "ftyp") return null;
  const ftypBodyLen = ftyp.end - ftyp.bodyStart;
  if (ftypBodyLen < 8 || (ftypBodyLen - 8) % 4 !== 0) return null;
  let recognizedBrand = HEIF_BRANDS.has(
    bytes.toString("latin1", ftyp.bodyStart, ftyp.bodyStart + 4),
  );
  for (let pos = ftyp.bodyStart + 8; !recognizedBrand && pos + 4 <= ftyp.end; pos += 4) {
    if (HEIF_BRANDS.has(bytes.toString("latin1", pos, pos + 4))) recognizedBrand = true;
  }
  if (!recognizedBrand) return null;

  let meta: IsoBox | null = null;
  const mdatRanges: Array<{ readonly start: number; readonly end: number }> = [];
  const zeroRanges: Array<{ readonly start: number; readonly end: number }> = [];
  const neutralizeBoxes: Array<IsoBox> = [];

  for (let pos = ftyp.end; pos < bytes.length;) {
    const box = readIsoBox(bytes, pos, bytes.length);
    if (box === null || !ISOBMFF_ALLOWED_TOP_LEVEL_BOXES.has(box.type) || box.type === "ftyp") {
      return null;
    }
    if (box.type === "meta") {
      if (meta !== null) return null;
      meta = box;
    } else if (box.type === "mdat") {
      mdatRanges.push({ start: box.bodyStart, end: box.end });
    } else if (box.type === "free" || box.type === "skip") {
      zeroRanges.push({ start: box.bodyStart, end: box.end });
    } else if (ISOBMFF_NEUTRALIZE_TO_FREE_BOXES.has(box.type)) {
      neutralizeBoxes.push(box);
    }
    pos = box.end;
  }
  if (meta === null || meta.bodyStart + 4 > meta.end || bytes[meta.bodyStart] !== 0) return null;

  let hdlr: IsoBox | null = null;
  let pitm: IsoBox | null = null;
  let iinf: IsoBox | null = null;
  let iloc: IsoBox | null = null;
  let iref: IsoBox | null = null;
  let iprp: IsoBox | null = null;
  let dinf: IsoBox | null = null;
  let idat: IsoBox | null = null;

  for (let pos = meta.bodyStart + 4; pos < meta.end;) {
    const child = readIsoBox(bytes, pos, meta.end);
    if (child === null || !ISOBMFF_ALLOWED_META_BOXES.has(child.type)) return null;
    if (child.type === "hdlr") {
      if (hdlr !== null) return null;
      hdlr = child;
    } else if (child.type === "pitm") {
      if (pitm !== null) return null;
      pitm = child;
    } else if (child.type === "iinf") {
      if (iinf !== null) return null;
      iinf = child;
    } else if (child.type === "iloc") {
      if (iloc !== null) return null;
      iloc = child;
    } else if (child.type === "iref") {
      if (iref !== null) return null;
      iref = child;
    } else if (child.type === "iprp") {
      if (iprp !== null) return null;
      iprp = child;
    } else if (child.type === "dinf") {
      if (dinf !== null) return null;
      dinf = child;
    } else if (child.type === "idat") {
      if (idat !== null) return null;
      idat = child;
    } else if (child.type === "free" || child.type === "skip") {
      zeroRanges.push({ start: child.bodyStart, end: child.end });
    } else if (ISOBMFF_NEUTRALIZE_TO_FREE_BOXES.has(child.type)) {
      neutralizeBoxes.push(child);
    }
    pos = child.end;
  }

  if (hdlr === null || pitm === null || iinf === null || iloc === null) return null;
  if (
    hdlr.bodyStart + 12 > hdlr.end ||
    bytes.toString("latin1", hdlr.bodyStart + 8, hdlr.bodyStart + 12) !== "pict"
  ) {
    return null;
  }
  // Strip hdlr name string (offset 24..end in FullBox body: version/flags 4 + pre_defined 4 + handler_type 4 + reserved 12).
  if (hdlr.bodyStart + 24 < hdlr.end) {
    zeroRanges.push({ start: hdlr.bodyStart + 24, end: hdlr.end });
  }

  // Strip ICC profiles (prof / rICC) inside iprp/ipco/colr without shifting box offsets.
  if (iprp !== null) {
    for (let pos = iprp.bodyStart; pos < iprp.end;) {
      const iprpChild = readIsoBox(bytes, pos, iprp.end);
      if (iprpChild === null) return null;
      if (iprpChild.type === "ipco") {
        for (let cPos = iprpChild.bodyStart; cPos < iprpChild.end;) {
          const prop = readIsoBox(bytes, cPos, iprpChild.end);
          if (prop === null) return null;
          if (prop.type === "colr" && prop.bodyStart + 4 <= prop.end) {
            const colourType = bytes.toString("latin1", prop.bodyStart, prop.bodyStart + 4);
            if (colourType === "prof" || colourType === "rICC") {
              neutralizeBoxes.push(prop);
            }
          }
          cPos = prop.end;
        }
      }
      pos = iprpChild.end;
    }
  }

  // Strip external URLs inside dinf/dref.
  if (dinf !== null) {
    for (let pos = dinf.bodyStart; pos < dinf.end;) {
      const dref = readIsoBox(bytes, pos, dinf.end);
      if (dref === null) return null;
      if (dref.type === "dref" && dref.bodyStart + 8 <= dref.end) {
        const entryCount = bytes.readUInt32BE(dref.bodyStart + 4);
        let dPos = dref.bodyStart + 8;
        for (let i = 0; i < entryCount && dPos < dref.end; i++) {
          const entry = readIsoBox(bytes, dPos, dref.end);
          if (entry === null) return null;
          if ((entry.type === "url " || entry.type === "urn ") && entry.bodyStart + 4 < entry.end) {
            zeroRanges.push({ start: entry.bodyStart + 4, end: entry.end });
          }
          dPos = entry.end;
        }
      }
      pos = dref.end;
    }
  }

  if (pitm.bodyStart + 4 > pitm.end) return null;
  const pitmVersion = bytes[pitm.bodyStart]!;
  if (pitmVersion !== 0 && pitmVersion !== 1) return null;
  const primaryItemId = readIsoUInt(bytes, pitm.bodyStart + 4, pitmVersion === 0 ? 2 : 4);
  if (primaryItemId === null) return null;

  // Pre-scan iref for embedded thumbnail (`thmb`) item IDs so their extents and infe entries are stripped.
  const thumbnailIds = new Set<number>();
  if (iref !== null) {
    if (iref.bodyStart + 4 > iref.end) return null;
    const irefVersion = bytes[iref.bodyStart]!;
    if (irefVersion !== 0 && irefVersion !== 1) return null;
    const refIdSize = irefVersion === 0 ? 2 : 4;
    for (let pos = iref.bodyStart + 4; pos < iref.end;) {
      const refBox = readIsoBox(bytes, pos, iref.end);
      if (refBox === null || refBox.bodyStart + refIdSize + 2 > refBox.end) return null;
      const fromId = readIsoUInt(bytes, refBox.bodyStart, refIdSize);
      const refCount = readIsoUInt(bytes, refBox.bodyStart + refIdSize, 2);
      if (
        fromId === null ||
        refCount === null ||
        refBox.bodyStart + refIdSize + 2 + refCount * refIdSize !== refBox.end
      ) {
        return null;
      }
      if (refBox.type === "thmb" && fromId !== primaryItemId) {
        thumbnailIds.add(fromId);
      }
      pos = refBox.end;
    }
  }

  if (iinf.bodyStart + 4 > iinf.end) return null;
  const iinfVersion = bytes[iinf.bodyStart]!;
  const entryCountSize = iinfVersion === 0 ? 2 : 4;
  const entryCount = readIsoUInt(bytes, iinf.bodyStart + 4, entryCountSize);
  if (entryCount === null) return null;

  const metadataIds = new Set<number>(thumbnailIds);
  const metadataInfes: Array<{ readonly infe: IsoBox; readonly itemTypeOffset: number }> = [];
  let iinfPos = iinf.bodyStart + 4 + entryCountSize;
  for (let i = 0; i < entryCount; i++) {
    const infe = readIsoBox(bytes, iinfPos, iinf.end);
    if (infe === null || infe.type !== "infe" || infe.bodyStart + 4 > infe.end) return null;
    const infeVersion = bytes[infe.bodyStart]!;
    if (infeVersion !== 2 && infeVersion !== 3) return null;
    const idSize = infeVersion === 2 ? 2 : 4;
    const itemId = readIsoUInt(bytes, infe.bodyStart + 4, idSize);
    const protectionIndex = readIsoUInt(bytes, infe.bodyStart + 4 + idSize, 2);
    const itemTypeOffset = infe.bodyStart + 4 + idSize + 2;
    if (itemId === null || protectionIndex !== 0 || itemTypeOffset + 4 > infe.end) return null;
    const itemType = bytes.toString("latin1", itemTypeOffset, itemTypeOffset + 4);
    if (ISOBMFF_METADATA_ITEM_TYPES.has(itemType) || thumbnailIds.has(itemId)) {
      if (itemId === primaryItemId) return null;
      metadataIds.add(itemId);
      metadataInfes.push({ infe, itemTypeOffset });
    } else if (itemTypeOffset + 4 < infe.end) {
      // Strip item_name strings on kept image infe boxes.
      zeroRanges.push({ start: itemTypeOffset + 4, end: infe.end });
    }
    iinfPos = infe.end;
  }
  if (iinfPos !== iinf.end) return null;

  if (iloc.bodyStart + 6 > iloc.end) return null;
  const ilocVersion = bytes[iloc.bodyStart]!;
  if (ilocVersion > 2) return null;
  const sizeByte0 = bytes[iloc.bodyStart + 4]!;
  const sizeByte1 = bytes[iloc.bodyStart + 5]!;
  const offsetSize = sizeByte0 >> 4;
  const lengthSize = sizeByte0 & 0x0f;
  const baseOffsetSize = sizeByte1 >> 4;
  const indexSize = ilocVersion >= 1 ? sizeByte1 & 0x0f : 0;
  if (
    !isValidIsoFieldSize(offsetSize) ||
    !isValidIsoFieldSize(lengthSize) ||
    !isValidIsoFieldSize(baseOffsetSize) ||
    !isValidIsoFieldSize(indexSize)
  ) {
    return null;
  }

  let ilocPos = iloc.bodyStart + 6;
  const itemCountSize = ilocVersion < 2 ? 2 : 4;
  const itemCount = readIsoUInt(bytes, ilocPos, itemCountSize, iloc.end);
  if (itemCount === null) return null;
  ilocPos += itemCountSize;

  const metadataExtents: Array<ByteRange> = [];
  const nonMetadataExtents: Array<ByteRange> = [];
  const itemIdSize = ilocVersion < 2 ? 2 : 4;
  const itemHeaderSize = itemIdSize + (ilocVersion >= 1 ? 2 : 0) + 2 + baseOffsetSize + 2;
  const extentStride = (ilocVersion >= 1 ? indexSize : 0) + offsetSize + lengthSize;

  if (itemCount * itemHeaderSize > iloc.end - ilocPos) return null;

  for (let i = 0; i < itemCount; i++) {
    const itemId = readIsoUInt(bytes, ilocPos, itemIdSize, iloc.end);
    if (itemId === null) return null;
    ilocPos += itemIdSize;

    let constructionMethod = 0;
    if (ilocVersion >= 1) {
      const cmField = readIsoUInt(bytes, ilocPos, 2, iloc.end);
      if (cmField === null) return null;
      constructionMethod = cmField & 0x0f;
      ilocPos += 2;
    }

    const dataReferenceIndex = readIsoUInt(bytes, ilocPos, 2, iloc.end);
    if (dataReferenceIndex === null) return null;
    ilocPos += 2;

    const baseOffset = readIsoUInt(bytes, ilocPos, baseOffsetSize, iloc.end);
    if (baseOffset === null) return null;
    ilocPos += baseOffsetSize;

    const extentCount = readIsoUInt(bytes, ilocPos, 2, iloc.end);
    if (extentCount === null) return null;
    ilocPos += 2;

    if (extentStride === 0) {
      if (extentCount > 1) return null;
    } else if (extentCount * extentStride > iloc.end - ilocPos) {
      return null;
    }

    const isMetadata = metadataIds.has(itemId);
    if (isMetadata && dataReferenceIndex !== 0) return null;

    for (let e = 0; e < extentCount; e++) {
      if (ilocVersion >= 1 && indexSize > 0) {
        if (ilocPos + indexSize > iloc.end) return null;
        ilocPos += indexSize;
      }
      const extentOffset = readIsoUInt(bytes, ilocPos, offsetSize, iloc.end);
      if (extentOffset === null) return null;
      ilocPos += offsetSize;

      const extentLength = readIsoUInt(bytes, ilocPos, lengthSize, iloc.end);
      if (extentLength === null) return null;
      ilocPos += lengthSize;

      if (isMetadata) {
        if (lengthSize === 0) return null;
        if (extentLength === 0) continue;
        if (constructionMethod === 0) {
          const start = baseOffset + extentOffset;
          const end = start + extentLength;
          if (start < 0 || end > bytes.length || !isWithinSortedRanges(mdatRanges, start, end)) {
            return null;
          }
          metadataExtents.push({ start, end });
        } else if (constructionMethod === 1) {
          if (idat === null) return null;
          const start = idat.bodyStart + baseOffset + extentOffset;
          const end = start + extentLength;
          if (start < idat.bodyStart || end > idat.end) return null;
          metadataExtents.push({ start, end });
        } else {
          return null;
        }
      } else if (lengthSize > 0 && extentLength > 0) {
        if (constructionMethod === 0) {
          nonMetadataExtents.push({
            start: baseOffset + extentOffset,
            end: baseOffset + extentOffset + extentLength,
          });
        } else if (constructionMethod === 1 && idat !== null) {
          nonMetadataExtents.push({
            start: idat.bodyStart + baseOffset + extentOffset,
            end: idat.bodyStart + baseOffset + extentOffset + extentLength,
          });
        }
      }
    }
  }
  if (ilocPos !== iloc.end) return null;

  const mergedMetadataExtents = mergeSortedRanges(metadataExtents);
  const mergedNonMetadataExtents = mergeSortedRanges(nonMetadataExtents);
  if (rangesOverlap(mergedMetadataExtents, mergedNonMetadataExtents)) {
    return null;
  }

  let irefDropped = false;
  const keptIrefBoxes: Array<IsoBox> = [];
  if (iref !== null) {
    if (iref.bodyStart + 4 > iref.end) return null;
    const irefVersion = bytes[iref.bodyStart]!;
    if (irefVersion !== 0 && irefVersion !== 1) return null;
    const refIdSize = irefVersion === 0 ? 2 : 4;
    for (let pos = iref.bodyStart + 4; pos < iref.end;) {
      const refBox = readIsoBox(bytes, pos, iref.end);
      if (refBox === null || refBox.bodyStart + refIdSize + 2 > refBox.end) return null;
      const fromId = readIsoUInt(bytes, refBox.bodyStart, refIdSize);
      const refCount = readIsoUInt(bytes, refBox.bodyStart + refIdSize, 2);
      if (
        fromId === null ||
        refCount === null ||
        refBox.bodyStart + refIdSize + 2 + refCount * refIdSize !== refBox.end
      ) {
        return null;
      }
      let referencesMetadata =
        refBox.type === "cdsc" || refBox.type === "thmb" || metadataIds.has(fromId);
      for (let r = 0; !referencesMetadata && r < refCount; r++) {
        const toId = readIsoUInt(
          bytes,
          refBox.bodyStart + refIdSize + 2 + r * refIdSize,
          refIdSize,
        );
        if (toId !== null && metadataIds.has(toId)) referencesMetadata = true;
      }
      if (referencesMetadata) {
        irefDropped = true;
      } else {
        keptIrefBoxes.push(refBox);
      }
      pos = refBox.end;
    }
    if (irefDropped && iref.headerSize !== 8) return null;
  }

  let output: Buffer | undefined;
  const ensureOutput = () => (output ??= Buffer.from(bytes));

  for (const range of mergeSortedRanges([...mergedMetadataExtents, ...zeroRanges])) {
    if (hasNonZeroByte(bytes, range.start, range.end)) {
      ensureOutput().fill(0, range.start, range.end);
    }
  }
  for (const box of neutralizeBoxes) {
    const buf = ensureOutput();
    buf.write("free", box.start + 4);
    buf.fill(0, box.bodyStart, box.end);
  }
  for (const { infe, itemTypeOffset } of metadataInfes) {
    const buf = ensureOutput();
    // Mark neutralized item hidden and non-metadata without shifting box offsets.
    buf[infe.bodyStart + 3] = buf[infe.bodyStart + 3]! | 1;
    buf.write("skip", itemTypeOffset);
    buf.fill(0, itemTypeOffset + 4, infe.end);
  }
  if (iref !== null && irefDropped) {
    const buf = ensureOutput();
    if (keptIrefBoxes.length === 0) {
      buf.write("free", iref.start + 4);
      buf.fill(0, iref.bodyStart, iref.end);
    } else {
      const keptSlices = keptIrefBoxes.map((box) =>
        Buffer.from(bytes.subarray(box.start, box.end)),
      );
      const keptLen = keptSlices.reduce((sum, slice) => sum + slice.length, 0);
      const newIrefSize = 12 + keptLen;
      const delta = iref.end - iref.start - newIrefSize;
      if (delta < 8) return null;
      buf.writeUInt32BE(newIrefSize, iref.start);
      let writePos = iref.bodyStart + 4;
      for (const slice of keptSlices) {
        slice.copy(buf, writePos);
        writePos += slice.length;
      }
      buf.writeUInt32BE(delta, writePos);
      buf.write("free", writePos + 4);
      buf.fill(0, writePos + 8, iref.end);
    }
  }

  return output ?? bytes;
}

const stripByFormat = {
  jpeg: stripJpeg,
  png: stripPng,
  webp: stripWebp,
  gif: stripGif,
  isobmff: stripIsobmff,
};

export const stripImageMetadata = Effect.fnUntraced(function* (input: Uint8Array) {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const format = imageFormat(bytes);
  if (format === null) {
    yield* Effect.logWarning("Rejected image attachment with unsupported format.", {
      reason: "unsupported_format",
    });
    return yield* new ImageMetadataStripError({
      reason: "unsupported_format",
      format: null,
    });
  }
  const stripped = yield* Effect.try({
    try: () => stripByFormat[format](bytes),
    catch: () =>
      new ImageMetadataStripError({
        reason: "invalid_image_structure",
        format,
      }),
  });
  if (stripped === null) {
    yield* Effect.logWarning("Rejected image attachment with invalid structure.", {
      reason: "invalid_image_structure",
      format,
    });
    return yield* new ImageMetadataStripError({
      reason: "invalid_image_structure",
      format,
    });
  }
  return stripped;
});
