// @effect-diagnostics nodeBuiltinImport:off -- OOXML ZIP rewriting uses Node's native zlib/crc32.
import * as NodeZlib from "node:zlib";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Yauzl from "yauzl";

const PDF_SIGNATURE = Buffer.from("%PDF-", "ascii");
const ZIP_SIGNATURE = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

const OOXML_EXTENSIONS = new Set([".docx", ".xlsx", ".pptx"]);
const OOXML_MIME_TYPES = new Set([
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
]);

const PDF_INFO_KEYS = new Set([
  "Author",
  "Creator",
  "Producer",
  "CreationDate",
  "ModDate",
  "Title",
  "Subject",
  "Keywords",
]);

const OOXML_CORE_TAGS = [
  "creator",
  "lastModifiedBy",
  "created",
  "modified",
  "title",
  "subject",
  "description",
  "keywords",
];

const OOXML_APP_TAGS = ["Application", "Company", "Manager", "AppVersion"];

const MAX_ZIP_ENTRIES = 4096;
const MAX_XML_METADATA_BYTES = 2 * 1024 * 1024;
const ZIP_STORED = 0;
const ZIP_DEFLATED = 8;
const ZIP_UTF8_FLAG = 0x0800;

export class DocumentMetadataStripError extends Schema.TaggedError<DocumentMetadataStripError>()(
  "DocumentMetadataStripError",
  {
    reason: Schema.Literals(["invalid_document_structure"]),
    format: Schema.NullOr(Schema.String),
  },
) {
  override get message(): string {
    return "Document metadata could not be stripped because the document structure is invalid.";
  }
}

function normalizeMimeType(mimeType: string): string {
  return mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function isPdfHeader(bytes: Buffer): boolean {
  const searchLimit = Math.min(bytes.length, 1024);
  return bytes.subarray(0, searchLimit).indexOf(PDF_SIGNATURE) !== -1;
}

function isZipHeader(bytes: Buffer): boolean {
  return bytes.length >= 4 && bytes.subarray(0, 4).equals(ZIP_SIGNATURE);
}

export function mayHaveDocumentMetadata(
  header: Uint8Array,
  mimeType: string,
  extension: string,
): boolean {
  const bytes = Buffer.from(header.buffer, header.byteOffset, header.byteLength);
  const normalizedMime = normalizeMimeType(mimeType);
  const normalizedExt = extension.toLowerCase();

  if (isPdfHeader(bytes) || normalizedMime === "application/pdf" || normalizedExt === ".pdf") {
    return true;
  }
  if (OOXML_EXTENSIONS.has(normalizedExt) || OOXML_MIME_TYPES.has(normalizedMime)) {
    return true;
  }
  if (normalizedMime === "image/svg+xml" || normalizedExt === ".svg") {
    return true;
  }
  return false;
}

function isPdfWhitespace(byte: number): boolean {
  return (
    byte === 0x00 ||
    byte === 0x09 ||
    byte === 0x0a ||
    byte === 0x0c ||
    byte === 0x0d ||
    byte === 0x20
  );
}

function isPdfDelimiter(byte: number): boolean {
  return (
    byte === 0x28 ||
    byte === 0x29 ||
    byte === 0x3c ||
    byte === 0x3e ||
    byte === 0x5b ||
    byte === 0x5d ||
    byte === 0x7b ||
    byte === 0x7d ||
    byte === 0x2f ||
    byte === 0x25
  );
}

function isHexChar(byte: number): boolean {
  return (
    (byte >= 0x30 && byte <= 0x39) ||
    (byte >= 0x41 && byte <= 0x46) ||
    (byte >= 0x61 && byte <= 0x66)
  );
}

function matchAsciiCaseInsensitive(buf: Buffer, offset: number, needle: string): boolean {
  if (offset + needle.length > buf.length) return false;
  for (let i = 0; i < needle.length; i++) {
    let ch = buf[offset + i]!;
    if (ch >= 0x41 && ch <= 0x5a) ch += 0x20;
    if (ch !== needle.charCodeAt(i)) return false;
  }
  return true;
}

function blankXmpPacketsInPlace(out: Buffer): void {
  const openTag = "<x:xmpmeta";
  const closeTag = "</x:xmpmeta>";
  let pos = 0;
  while (pos < out.length) {
    const start = out.indexOf(0x3c, pos); // '<'
    if (start === -1) break;
    if (!matchAsciiCaseInsensitive(out, start, openTag)) {
      pos = start + 1;
      continue;
    }
    let end = -1;
    let search = start + openTag.length;
    while (search < out.length) {
      const candidate = out.indexOf(0x3c, search);
      if (candidate === -1) break;
      if (matchAsciiCaseInsensitive(out, candidate, closeTag)) {
        end = candidate + closeTag.length;
        break;
      }
      search = candidate + 1;
    }
    if (end === -1) {
      pos = start + 1;
      continue;
    }
    out.fill(0x20, start, end);
    pos = end;
  }
}

function isStreamKeywordAt(buf: Buffer, offset: number): number {
  if (offset + 7 > buf.length) return -1;
  if (
    buf[offset] !== 0x73 ||
    buf[offset + 1] !== 0x74 ||
    buf[offset + 2] !== 0x72 ||
    buf[offset + 3] !== 0x65 ||
    buf[offset + 4] !== 0x61 ||
    buf[offset + 5] !== 0x6d
  ) {
    return -1;
  }
  if (offset > 0) {
    const prev = buf[offset - 1]!;
    if (!isPdfWhitespace(prev) && !isPdfDelimiter(prev)) return -1;
  }
  if (buf[offset + 6] === 0x0a) return offset + 7;
  if (buf[offset + 6] === 0x0d && buf[offset + 7] === 0x0a) return offset + 8;
  return -1;
}

const ENDSTREAM_BYTES = Buffer.from("endstream", "ascii");

function stripPdfMetadata(input: Buffer): Uint8Array {
  if (!isPdfHeader(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  const out = Buffer.from(input);

  // Blank XMP packets first (they live inside metadata streams, and equal-length spaces preserve stream /Length and xref offsets).
  blankXmpPacketsInPlace(out);

  let pos = 0;
  while (pos < out.length) {
    const byte = out[pos]!;

    // Skip over binary/compressed streams so we never corrupt page content or embedded images.
    if (byte === 0x73) {
      const streamBodyStart = isStreamKeywordAt(out, pos);
      if (streamBodyStart !== -1) {
        const endstream = out.indexOf(ENDSTREAM_BYTES, streamBodyStart);
        if (endstream === -1) break;
        pos = endstream + ENDSTREAM_BYTES.length;
        continue;
      }
    }

    if (byte !== 0x2f) {
      pos += 1;
      continue;
    }

    const nameStart = pos + 1;
    let nameEnd = nameStart;
    while (
      nameEnd < out.length &&
      !isPdfWhitespace(out[nameEnd]!) &&
      !isPdfDelimiter(out[nameEnd]!)
    ) {
      nameEnd += 1;
    }
    const key = out.toString("latin1", nameStart, nameEnd);
    pos = nameEnd;

    if (!PDF_INFO_KEYS.has(key)) {
      continue;
    }

    while (pos < out.length && isPdfWhitespace(out[pos]!)) {
      pos += 1;
    }
    if (pos >= out.length) break;

    if (out[pos] === 0x28) {
      // PDF literal string (...)
      const strStart = pos;
      let depth = 1;
      let cursor = strStart + 1;
      while (cursor < out.length && depth > 0) {
        const ch = out[cursor]!;
        if (ch === 0x5c) {
          cursor += 2;
          continue;
        }
        if (ch === 0x28) depth += 1;
        else if (ch === 0x29) depth -= 1;
        cursor += 1;
      }
      if (depth === 0) {
        const strEnd = cursor; // exclusive, points after ')'
        if (strEnd - strStart > 2) {
          out[strStart] = 0x28;
          out[strStart + 1] = 0x29;
          out.fill(0x20, strStart + 2, strEnd);
        }
        pos = strEnd;
      }
    } else if (out[pos] === 0x3c && out[pos + 1] !== 0x3c) {
      // PDF hex string <...> (distinct from dictionary '<<')
      const hexStart = pos;
      let cursor = hexStart + 1;
      let validHex = true;
      while (cursor < out.length && out[cursor] !== 0x3e) {
        const ch = out[cursor]!;
        if (!isHexChar(ch) && !isPdfWhitespace(ch)) {
          validHex = false;
          break;
        }
        cursor += 1;
      }
      if (validHex && cursor < out.length && out[cursor] === 0x3e) {
        const hexEnd = cursor + 1;
        if (hexEnd - hexStart > 2) {
          out[hexStart] = 0x3c;
          out[hexStart + 1] = 0x3e;
          out.fill(0x20, hexStart + 2, hexEnd);
        }
        pos = hexEnd;
      }
    }
  }

  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

function decodeXmlBuffer(data: Buffer): string {
  const encoding =
    (data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0x3c && data[1] === 0)
      ? "utf-16le"
      : (data[0] === 0xfe && data[1] === 0xff) || (data[0] === 0 && data[1] === 0x3c)
        ? "utf-16be"
        : "utf-8";
  return new TextDecoder(encoding).decode(data);
}

function stripXmlElements(xml: string, localNames: ReadonlyArray<string>): string {
  let cleaned = xml.replace(/<!--[\s\S]*?-->/g, "");
  for (const name of localNames) {
    const pairPattern = new RegExp(
      `<(?:[A-Za-z_][\\w.-]*:)?${name}\\b[^>]*>[\\s\\S]*?<\\/(?:[A-Za-z_][\\w.-]*:)?${name}\\s*>`,
      "gi",
    );
    const selfClosingPattern = new RegExp(`<(?:[A-Za-z_][\\w.-]*:)?${name}\\b[^>]*\\/>`, "gi");
    cleaned = cleaned.replace(pairPattern, "").replace(selfClosingPattern, "");
  }
  return cleaned;
}

interface ZipEntryData {
  readonly fileName: Buffer;
  readonly utf8: boolean;
  readonly compressionMethod: number;
  readonly crc32: number;
  readonly compressedData: Buffer;
  readonly uncompressedSize: number;
  readonly externalFileAttributes: number;
}

function buildZipBuffer(entries: ReadonlyArray<ZipEntryData>): Uint8Array {
  const localParts: Array<Buffer> = [];
  const centralParts: Array<Buffer> = [];
  let offset = 0;

  for (const entry of entries) {
    const flags = entry.utf8 ? ZIP_UTF8_FLAG : 0;
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed to extract
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(entry.compressionMethod, 8);
    localHeader.writeUInt16LE(0, 10); // zeroed mod time
    localHeader.writeUInt16LE(0x0021, 12); // deterministic neutral date (1980-01-01)
    localHeader.writeUInt32LE(entry.crc32 >>> 0, 14);
    localHeader.writeUInt32LE(entry.compressedData.length >>> 0, 18);
    localHeader.writeUInt32LE(entry.uncompressedSize >>> 0, 22);
    localHeader.writeUInt16LE(entry.fileName.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    localParts.push(localHeader, entry.fileName, entry.compressedData);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(entry.compressionMethod, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x0021, 14);
    centralHeader.writeUInt32LE(entry.crc32 >>> 0, 16);
    centralHeader.writeUInt32LE(entry.compressedData.length >>> 0, 20);
    centralHeader.writeUInt32LE(entry.uncompressedSize >>> 0, 24);
    centralHeader.writeUInt16LE(entry.fileName.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra field length
    centralHeader.writeUInt16LE(0, 32); // file comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(entry.externalFileAttributes >>> 0, 38);
    centralHeader.writeUInt32LE(offset >>> 0, 42);

    centralParts.push(centralHeader, entry.fileName);

    offset += localHeader.length + entry.fileName.length + entry.compressedData.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length >>> 0, 12);
  eocd.writeUInt32LE(offset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);

  const combined = Buffer.concat([...localParts, centralDirectory, eocd]);
  return new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength);
}

function readZipStream(
  zip: Yauzl.ZipFile,
  entry: Yauzl.Entry,
  options: { readonly decompress: boolean; readonly maxBytes: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const open = (callback: (err: Error | null, stream?: NodeJS.ReadableStream) => void) => {
      if (!options.decompress && entry.isCompressed()) {
        zip.openReadStream(entry, { decompress: false }, callback);
      } else {
        zip.openReadStream(entry, callback);
      }
    };
    open((error, stream) => {
      if (error || !stream) {
        reject(error ?? new Error("Failed to open zip entry stream."));
        return;
      }
      const chunks: Array<Buffer> = [];
      let total = 0;
      stream.on("error", reject);
      stream.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > options.maxBytes) {
          reject(new Error("Zip entry exceeds size limit."));
          return;
        }
        chunks.push(chunk);
      });
      stream.on("end", () => resolve(Buffer.concat(chunks)));
    });
  });
}

async function stripOoxmlMetadata(input: Buffer): Promise<Uint8Array> {
  if (!isZipHeader(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }

  const zip = await new Promise<Yauzl.ZipFile>((resolve, reject) => {
    Yauzl.fromBuffer(
      input,
      { lazyEntries: true, validateEntrySizes: true, decodeStrings: false },
      (error, result) => {
        if (error || !result) reject(error ?? new Error("Invalid ZIP archive."));
        else resolve(result);
      },
    );
  });

  try {
    if (zip.entryCount > MAX_ZIP_ENTRIES) {
      throw new Error("ZIP entry count exceeds limit.");
    }

    const entries: Array<ZipEntryData> = [];
    let modified = false;

    await new Promise<void>((resolve, reject) => {
      let seen = 0;
      zip.on("error", reject);
      zip.on("end", resolve);
      zip.on("entry", (entry: Yauzl.Entry) => {
        if (++seen > MAX_ZIP_ENTRIES) {
          reject(new Error("ZIP entry count exceeds limit."));
          return;
        }
        if ((entry.generalPurposeBitFlag & 1) !== 0) {
          reject(new Error("Encrypted ZIP archives are not supported."));
          return;
        }
        if (entry.compressionMethod !== ZIP_STORED && entry.compressionMethod !== ZIP_DEFLATED) {
          reject(new Error("Unsupported ZIP compression method."));
          return;
        }

        const rawName = Buffer.isBuffer(entry.fileName)
          ? entry.fileName
          : Buffer.from(entry.fileName, "utf8");
        const normalizedName = rawName
          .toString("utf8")
          .replaceAll("\\", "/")
          .replace(/^\/+/, "")
          .toLowerCase();
        const isCoreProps = normalizedName === "docprops/core.xml";
        const isAppProps = normalizedName === "docprops/app.xml";
        const isDirectory = normalizedName.endsWith("/") && entry.uncompressedSize === 0;
        const utf8 = (entry.generalPurposeBitFlag & ZIP_UTF8_FLAG) !== 0;

        const processEntry = async () => {
          if (isDirectory) {
            entries.push({
              fileName: rawName,
              utf8,
              compressionMethod: ZIP_STORED,
              crc32: 0,
              compressedData: Buffer.alloc(0),
              uncompressedSize: 0,
              externalFileAttributes: entry.externalFileAttributes,
            });
            return;
          }

          if (isCoreProps || isAppProps) {
            if (entry.uncompressedSize > MAX_XML_METADATA_BYTES) {
              throw new Error("OOXML metadata XML exceeds size limit.");
            }
            const rawXml = await readZipStream(zip, entry, {
              decompress: true,
              maxBytes: MAX_XML_METADATA_BYTES,
            });
            const decoded = decodeXmlBuffer(rawXml);
            const cleanedText = stripXmlElements(
              decoded,
              isCoreProps ? OOXML_CORE_TAGS : OOXML_APP_TAGS,
            );
            const cleanedBytes = Buffer.from(cleanedText, "utf8");
            const deflated = NodeZlib.deflateRawSync(cleanedBytes);
            const useDeflate = deflated.length < cleanedBytes.length;
            modified = true;
            entries.push({
              fileName: rawName,
              utf8: true,
              compressionMethod: useDeflate ? ZIP_DEFLATED : ZIP_STORED,
              crc32: NodeZlib.crc32(cleanedBytes),
              compressedData: useDeflate ? deflated : cleanedBytes,
              uncompressedSize: cleanedBytes.length,
              externalFileAttributes: entry.externalFileAttributes,
            });
            return;
          }

          const rawData = await readZipStream(zip, entry, {
            decompress: false,
            maxBytes: Math.max(entry.compressedSize, input.length) + 1024,
          });
          entries.push({
            fileName: rawName,
            utf8,
            compressionMethod: entry.compressionMethod,
            crc32: entry.crc32,
            compressedData: rawData,
            uncompressedSize: entry.uncompressedSize,
            externalFileAttributes: entry.externalFileAttributes,
          });
        };

        processEntry()
          .then(() => zip.readEntry())
          .catch(reject);
      });
      zip.readEntry();
    });

    if (!modified) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    return buildZipBuffer(entries);
  } finally {
    zip.close();
  }
}

const SVG_EDITOR_ATTR_PATTERN =
  /\s+(?:xmlns:(?:inkscape|sodipodi|sketch|figma|illustrator|adobe|serif|vectornator|i|rdf|cc|dc)|(?:inkscape|sodipodi|sketch|figma|illustrator|adobe|serif|vectornator|i):[A-Za-z_][\w.-]*)\s*=\s*(?:"[^"]*"|'[^']*')/gi;

const SVG_LOCAL_PATH_DATA_ATTR_PATTERN =
  /\s+data-[A-Za-z0-9_.-]+\s*=\s*(?:"[^"]*(?:file:\/\/|\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^"]*"|'[^']*(?:file:\/\/|\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^']*')/gi;

function stripSvgMetadata(input: Buffer): Uint8Array {
  const text = decodeXmlBuffer(input);
  if (!/<(?:[A-Za-z_][\w.-]*:)?svg\b/i.test(text)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }

  let cleaned = text.replace(/<!--[\s\S]*?-->/g, "");
  cleaned = cleaned
    .replace(
      /<(?:[A-Za-z_][\w.-]*:)?metadata\b[^>]*>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?metadata\s*>/gi,
      "",
    )
    .replace(/<(?:[A-Za-z_][\w.-]*:)?metadata\b[^>]*\/>/gi, "")
    .replace(/<sodipodi:namedview\b[^>]*>[\s\S]*?<\/sodipodi:namedview\s*>/gi, "")
    .replace(/<sodipodi:namedview\b[^>]*\/>/gi, "");

  // Strip editor namespace declarations and attributes only inside opening tags.
  cleaned = cleaned.replace(/<[A-Za-z_][\w:.-]*(?:\s+[^<>]*)?>/g, (tag) =>
    tag.replace(SVG_EDITOR_ATTR_PATTERN, "").replace(SVG_LOCAL_PATH_DATA_ATTR_PATTERN, ""),
  );

  const encoded = Buffer.from(cleaned, "utf8");
  return new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
}

export const stripDocumentMetadata = Effect.fn("DocumentMetadata.strip")(function* (
  bytes: Uint8Array,
  options: { readonly mimeType: string; readonly extension: string },
) {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const normalizedMime = normalizeMimeType(options.mimeType);
  const normalizedExt = options.extension.toLowerCase();

  if (isPdfHeader(buffer) || normalizedMime === "application/pdf" || normalizedExt === ".pdf") {
    return stripPdfMetadata(buffer);
  }

  if (OOXML_EXTENSIONS.has(normalizedExt) || OOXML_MIME_TYPES.has(normalizedMime)) {
    return yield* Effect.tryPromise({
      try: () => stripOoxmlMetadata(buffer),
      catch: () =>
        new DocumentMetadataStripError({
          reason: "invalid_document_structure",
          format: normalizedExt || normalizedMime || "ooxml",
        }),
    });
  }

  if (normalizedMime === "image/svg+xml" || normalizedExt === ".svg") {
    return stripSvgMetadata(buffer);
  }

  return bytes;
});
