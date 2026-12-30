import {
  EncryptedPDFError,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFString,
} from "@cantoo/pdf-lib";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Fflate from "fflate";
import { SaxesParser } from "saxes";
import * as Yauzl from "yauzl";

import { stripImageMetadata, stripJpeg } from "./imageMetadata.ts";

const PDF_SIGNATURE = Buffer.from("%PDF-", "ascii");
const ZIP_SIGNATURE = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

const OOXML_EXTENSIONS = new Set([".docx", ".xlsx", ".pptx"]);
const ODF_EXTENSIONS = new Set([".odt", ".ods", ".odp"]);
const EPUB_EXTENSIONS = new Set([".epub"]);
const ZIP_DOCUMENT_EXTENSIONS = new Set([
  ...OOXML_EXTENSIONS,
  ...ODF_EXTENSIONS,
  ...EPUB_EXTENSIONS,
]);

const ZIP_DOCUMENT_MIME_TYPES = new Set([
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.oasis.opendocument.text",
  "application/vnd.oasis.opendocument.spreadsheet",
  "application/vnd.oasis.opendocument.presentation",
  "application/epub+zip",
]);

const OOXML_CORE_STRIP_TAGS = new Set([
  "creator",
  "lastmodifiedby",
  "created",
  "modified",
  "title",
  "subject",
  "description",
  "keywords",
  "category",
  "contentstatus",
  "revision",
]);

const OOXML_APP_STRIP_TAGS = new Set([
  "application",
  "company",
  "manager",
  "appversion",
  "template",
  "totaltime",
]);

const ODF_META_STRIP_TAGS = new Set([
  "initial-creator",
  "creator",
  "creation-date",
  "date",
  "generator",
  "title",
  "subject",
  "description",
  "keyword",
  "editing-cycles",
  "editing-duration",
  "user-defined",
  "printed-by",
  "print-date",
]);

const EPUB_OPF_STRIP_TAGS = new Set(["creator", "contributor", "publisher"]);

const MAX_ZIP_ENTRIES = 4096;
const MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;
const MAX_ZIP_COMPRESSION_RATIO = 100;
const ZIP_RATIO_CHECK_THRESHOLD_BYTES = 1024 * 1024;
const ZIP_STORED = 0;
const ZIP_DEFLATED = 8;

// @effect-diagnostics-next-line globalDate:off -- fflate zipSync checks local year >= 1980; 1980-01-02 UTC is 1980 in every timezone (UTC-12..UTC+14).
const DETERMINISTIC_ZIP_MTIME = new Date(Date.UTC(1980, 0, 2, 0, 0, 0));

const EMBEDDED_RASTER_EXTENSIONS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".gif",
  ".heic",
  ".heif",
  ".avif",
]);

export class DocumentMetadataStripError extends Schema.TaggedError<DocumentMetadataStripError>()(
  "DocumentMetadataStripError",
  {
    reason: Schema.Literals([
      "invalid_document_structure",
      "encrypted_pdf",
      "signed_pdf",
      "unsafe_svg",
      "zip_security_violation",
    ]),
    format: Schema.NullOr(Schema.String),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "encrypted_pdf":
        return "Encrypted PDF attachments cannot be sanitized and are rejected.";
      case "signed_pdf":
        return "Digitally signed PDF attachments cannot be sanitized without breaking signatures and are rejected.";
      case "unsafe_svg":
        return "SVG attachment contains disallowed DTD, entity, or unsafe markup.";
      case "zip_security_violation":
        return "Document archive failed security validation (encryption, path traversal, or compression limit).";
      case "invalid_document_structure":
        return "Document metadata could not be stripped because the document structure is invalid.";
    }
  }
}

const isDocumentMetadataStripError = Schema.is(DocumentMetadataStripError);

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
  if (ZIP_DOCUMENT_EXTENSIONS.has(normalizedExt) || ZIP_DOCUMENT_MIME_TYPES.has(normalizedMime)) {
    return true;
  }
  if (normalizedMime === "image/svg+xml" || normalizedExt === ".svg") {
    return true;
  }
  return false;
}

function isSignedPdf(doc: PDFDocument): boolean {
  const catalog = doc.catalog;
  if (catalog.has(PDFName.of("Perms")) || catalog.has(PDFName.of("DSS"))) {
    return true;
  }
  const acroForm = catalog.lookupMaybe(PDFName.of("AcroForm"), PDFDict);
  if (acroForm) {
    const sigFlags = acroForm.lookupMaybe(PDFName.of("SigFlags"), PDFNumber);
    if (sigFlags && sigFlags.asNumber() !== 0) {
      return true;
    }
    const fields = acroForm.lookupMaybe(PDFName.of("Fields"), PDFArray);
    if (fields) {
      for (let i = 0; i < fields.size(); i++) {
        const field = fields.lookupMaybe(i, PDFDict);
        if (!field) continue;
        const ft = field.lookupMaybe(PDFName.of("FT"), PDFName);
        if (ft === PDFName.of("Sig")) return true;
        const v = field.lookupMaybe(PDFName.of("V"), PDFDict);
        if (v) {
          const vType = v.lookupMaybe(PDFName.of("Type"), PDFName);
          if (vType === PDFName.of("Sig") || vType === PDFName.of("DocTimeStamp")) return true;
        }
      }
    }
  }
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFDict) {
      const type = obj.lookupMaybe(PDFName.of("Type"), PDFName);
      if (type === PDFName.of("Sig") || type === PDFName.of("DocTimeStamp")) {
        return true;
      }
      const ft = obj.lookupMaybe(PDFName.of("FT"), PDFName);
      if (ft === PDFName.of("Sig")) {
        return true;
      }
    }
  }
  return false;
}

// Matches OS-identifying CJK font names across macOS/iOS, Windows, and Linux.
const OS_CJK_FONT_FAMILY_PATTERN =
  /(?:^|[\s"'_-])(?:pingfang(?:\s*(?:sc|tc|hk))?|hiragino(?:\s*(?:sans(?:\s*gb)?|kaku\s*gothic|maru\s*gothic|mincho))?|st(?:heiti|song|kaiti|fangsong)|(?:heiti|songti|kaiti)\s*(?:sc|tc)|apple\s*(?:sd\s*gothic\s*neo|ligothic|myungjo)|microsoft\s*(?:yahei|jhenghei)|(?:n)?simsun|simhei|fangsong|kaiti|dengxian|malgun\s*gothic|meiryo|ms\s*p?(?:gothic|mincho)|yu\s*(?:gothic|mincho)|p?mingliu|batang|gulim|dotum|noto\s*(?:sans|serif)\s*cjk(?:\s*(?:sc|tc|jp|kr|hk))?|source\s*han\s*(?:sans|serif)|wenquanyi|wqy|droid\s*sans\s*fallback|ar\s*pl\s*(?:uming|ukai))/i;

const OS_CJK_FONT_PDF_PATTERN =
  /(?:pingfang|hiragino|stheiti|stsong|stkaiti|stfangsong|heitisc|heititc|songtisc|songtitc|kaitisc|applesdgothicneo|appleligothic|applemyungjo|microsoftyahei|microsoftjhenghei|nsimsun|simsun|simhei|fangsong|kaiti|dengxian|malgungothic|meiryo|mspgothic|msgothic|mspmincho|msmincho|yugothic|yumincho|pmingliu|mingliu|batang|gulim|dotum|notosanscjk|notoserifcjk|sourcehansans|sourcehanserif|wenquanyi|wqy|droidsansfallback|arpluming|arplukai)/i;

function hasOsCjkFontFingerprint(fontName: string): boolean {
  const collapsed = fontName.replace(/[\s_-]+/g, "");
  return OS_CJK_FONT_FAMILY_PATTERN.test(fontName) || OS_CJK_FONT_PDF_PATTERN.test(collapsed);
}

function neutralizePdfFontName(name: PDFName): PDFName | null {
  const decoded = name.decodeText();
  const subsetMatch = /^([A-Z]{6}\+)(.+)$/.exec(decoded);
  const subsetPrefix = subsetMatch?.[1] ?? "";
  const baseName = subsetMatch?.[2] ?? decoded;
  if (!hasOsCjkFontFingerprint(baseName)) return null;
  return PDFName.of(`${subsetPrefix}Sans`);
}

function neutralizeSvgFontFamilyList(value: string): string {
  const families: Array<string> = [];
  for (const part of value.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const unquoted = trimmed.replace(/^['"]|['"]$/g, "").trim();
    const next = hasOsCjkFontFingerprint(unquoted) ? "sans-serif" : trimmed;
    if (next === "sans-serif" && families.includes("sans-serif")) continue;
    families.push(next);
  }
  return families.length > 0 ? families.join(", ") : "sans-serif";
}

function neutralizeSvgFontShorthand(value: string): string {
  // Replace quoted or bare OS CJK font family lists in CSS `font:` declarations.
  const quoted = value.replace(/(['"])([^'"]+)\1/g, (match, _quote, inner: string) =>
    hasOsCjkFontFingerprint(inner) ? "sans-serif" : match,
  );
  if (!hasOsCjkFontFingerprint(quoted)) return quoted;
  const sizeMatch = /\b\d+(?:\.\d+)?(?:px|pt|em|rem|%|ex|ch|vw|vh)(?:\s*\/\s*[^\s,]+)?\s+/i.exec(
    quoted,
  );
  if (sizeMatch) {
    const familyStart = sizeMatch.index + sizeMatch[0].length;
    const prefix = quoted.slice(0, familyStart);
    const familyPart = quoted.slice(familyStart);
    return `${prefix}${neutralizeSvgFontFamilyList(familyPart)}`;
  }
  return neutralizeSvgFontFamilyList(quoted);
}
function isDctDecodeImageStream(stream: PDFRawStream): boolean {
  const subtype = stream.dict.get(PDFName.of("Subtype"));
  if (subtype !== PDFName.of("Image")) return false;
  const filter = stream.dict.get(PDFName.of("Filter"));
  if (filter === PDFName.of("DCTDecode")) return true;
  if (filter instanceof PDFArray && filter.size() === 1) {
    return filter.get(0) === PDFName.of("DCTDecode");
  }
  return false;
}

async function stripPdfMetadata(input: Buffer): Promise<Uint8Array> {
  if (!isPdfHeader(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }

  let srcDoc: PDFDocument;
  try {
    srcDoc = await PDFDocument.load(input, {
      updateMetadata: false,
      ignoreEncryption: false,
      throwOnInvalidObject: false,
    });
  } catch (error) {
    if (
      error instanceof EncryptedPDFError ||
      (error instanceof Error && error.name === "EncryptedPDFError")
    ) {
      throw new DocumentMetadataStripError({ reason: "encrypted_pdf", format: "pdf" });
    }
    throw new DocumentMetadataStripError({ reason: "invalid_document_structure", format: "pdf" });
  }

  if (srcDoc.isEncrypted) {
    throw new DocumentMetadataStripError({ reason: "encrypted_pdf", format: "pdf" });
  }
  if (isSignedPdf(srcDoc)) {
    throw new DocumentMetadataStripError({ reason: "signed_pdf", format: "pdf" });
  }

  // Rebuild via PDFDocument.create + copyPages to perform Root-reachable GC and drop incremental ghost objects.
  const outDoc = await PDFDocument.create({ updateMetadata: false });
  const pageIndices = srcDoc.getPageIndices();
  if (pageIndices.length > 0) {
    const copiedPages = await outDoc.copyPages(srcDoc, pageIndices);
    for (const page of copiedPages) {
      outDoc.addPage(page);
    }
  }

  // Remove trailer /Info and any remaining metadata/author/embedded-file entries on reachable objects.
  delete outDoc.context.trailerInfo.Info;

  const metadataKey = PDFName.of("Metadata");
  const pieceInfoKey = PDFName.of("PieceInfo");
  const embeddedFilesKey = PDFName.of("EmbeddedFiles");
  const typeKey = PDFName.of("Type");
  const annotName = PDFName.of("Annot");
  const subtypeKey = PDFName.of("Subtype");
  const authorKey = PDFName.of("T");
  const lengthKey = PDFName.of("Length");
  const baseFontKey = PDFName.of("BaseFont");
  const fontNameKey = PDFName.of("FontName");
  const fontFamilyKey = PDFName.of("FontFamily");
  const visited = new WeakSet<object>();

  const stripDict = (dict: PDFDict) => {
    if (visited.has(dict)) return;
    visited.add(dict);
    dict.delete(metadataKey);
    dict.delete(pieceInfoKey);
    dict.delete(embeddedFilesKey);
    if (dict.get(typeKey) === annotName || (dict.has(subtypeKey) && dict.has(authorKey))) {
      dict.delete(authorKey);
    }
    for (const key of [baseFontKey, fontNameKey]) {
      const value = dict.get(key);
      if (value instanceof PDFName) {
        const neutral = neutralizePdfFontName(value);
        if (neutral !== null) dict.set(key, neutral);
      }
    }
    const fontFamily = dict.get(fontFamilyKey);
    if (fontFamily instanceof PDFString || fontFamily instanceof PDFHexString) {
      if (hasOsCjkFontFingerprint(fontFamily.decodeText())) {
        dict.delete(fontFamilyKey);
      }
    }
    for (const [, entry] of dict.entries()) {
      if (entry instanceof PDFDict) {
        stripDict(entry);
      } else if (entry instanceof PDFArray) {
        stripArray(entry);
      }
    }
  };

  const stripArray = (array: PDFArray) => {
    if (visited.has(array)) return;
    visited.add(array);
    for (let i = 0; i < array.size(); i++) {
      const item = array.get(i);
      if (item instanceof PDFDict) {
        stripDict(item);
      } else if (item instanceof PDFArray) {
        stripArray(item);
      }
    }
  };

  for (const [ref, obj] of outDoc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFDict) {
      stripDict(obj);
    } else if (obj instanceof PDFRawStream) {
      stripDict(obj.dict);
      if (isDctDecodeImageStream(obj)) {
        const strippedJpeg = stripJpeg(Buffer.from(obj.contents));
        if (strippedJpeg !== null) {
          const nextDict = obj.dict.clone(outDoc.context);
          nextDict.set(lengthKey, PDFNumber.of(strippedJpeg.length));
          const replacement = PDFRawStream.of(
            nextDict,
            new Uint8Array(strippedJpeg.buffer, strippedJpeg.byteOffset, strippedJpeg.byteLength),
          );
          outDoc.context.assign(ref as PDFRef, replacement);
        }
      }
    }
  }

  return await outDoc.save({ useObjectStreams: false, updateFieldAppearances: false });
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

function escapeXmlText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function splitQName(name: string): { readonly prefix: string; readonly local: string } {
  const colon = name.indexOf(":");
  if (colon === -1) return { prefix: "", local: name };
  return { prefix: name.slice(0, colon), local: name.slice(colon + 1) };
}

function sanitizeXmlWithSaxes(
  xml: string,
  options: {
    readonly stripElements?: ReadonlySet<string>;
    readonly stripRsid?: boolean;
    readonly stripAuthorAttrs?: boolean;
  },
): string {
  const parser = new SaxesParser({ xmlns: false });
  const parts: Array<string> = [];
  let skipDepth = 0;

  parser.on("doctype", () => {
    throw new Error("Disallowed DOCTYPE in XML.");
  });
  parser.on("opentag", (tag) => {
    if (skipDepth > 0) {
      skipDepth += 1;
      return;
    }
    const { local } = splitQName(tag.name);
    const localLower = local.toLowerCase();
    if (options.stripElements?.has(localLower)) {
      skipDepth = 1;
      return;
    }
    parts.push("<", tag.name);
    for (const [attrName, attrValue] of Object.entries(tag.attributes)) {
      const attrLocalLower = splitQName(attrName).local.toLowerCase();
      if (options.stripRsid && attrLocalLower.startsWith("rsid")) {
        continue;
      }
      if (
        options.stripAuthorAttrs &&
        (attrLocalLower === "author" ||
          attrLocalLower === "initials" ||
          (attrLocalLower === "date" &&
            (localLower === "comment" ||
              localLower === "ins" ||
              localLower === "del" ||
              localLower === "movefrom" ||
              localLower === "moveto")))
      ) {
        continue;
      }
      parts.push(" ", attrName, '="', escapeXmlAttr(attrValue), '"');
    }
    parts.push(tag.isSelfClosing ? "/>" : ">");
  });
  parser.on("closetag", (tag) => {
    if (skipDepth > 0) {
      skipDepth -= 1;
      return;
    }
    if (!tag.isSelfClosing) {
      parts.push("</", tag.name, ">");
    }
  });
  parser.on("text", (text: string) => {
    if (skipDepth === 0) parts.push(escapeXmlText(text));
  });
  parser.on("cdata", (cdata: string) => {
    if (skipDepth === 0) parts.push("<![CDATA[", cdata, "]]>");
  });
  parser.on("error", (err: Error) => {
    throw err;
  });

  parser.write(xml).close();
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${parts.join("")}`;
}

function readZipStream(zip: Yauzl.ZipFile, entry: Yauzl.Entry, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error || !stream) {
        reject(error ?? new Error("Failed to open zip entry stream."));
        return;
      }
      const chunks: Array<Buffer> = [];
      let total = 0;
      stream.on("error", reject);
      stream.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          reject(new Error("Zip entry exceeds size limit."));
          return;
        }
        chunks.push(chunk);
      });
      stream.on("end", () => resolve(Buffer.concat(chunks)));
    });
  });
}

function isSafeZipPath(name: string): boolean {
  if (name.length === 0 || name.includes("\0") || name.startsWith("/") || name.startsWith("\\")) {
    return false;
  }
  const normalized = name.replaceAll("\\", "/");
  if (/^[A-Za-z]:/.test(normalized)) return false;
  for (const segment of normalized.split("/")) {
    if (segment === "..") return false;
  }
  return true;
}

function extensionOfPath(filePath: string): string {
  const dot = filePath.lastIndexOf(".");
  const slash = filePath.lastIndexOf("/");
  if (dot <= slash) return "";
  return filePath.slice(dot).toLowerCase();
}

async function stripZipDocumentMetadata(input: Buffer, formatLabel: string): Promise<Uint8Array> {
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
      throw new DocumentMetadataStripError({
        reason: "zip_security_violation",
        format: formatLabel,
      });
    }

    const extracted = new Map<string, { readonly name: string; readonly data: Uint8Array }>();
    const seenLowerNames = new Set<string>();
    let totalUncompressed = 0;

    await new Promise<void>((resolve, reject) => {
      let seen = 0;
      zip.on("error", reject);
      zip.on("end", resolve);
      zip.on("entry", (entry: Yauzl.Entry) => {
        if (++seen > MAX_ZIP_ENTRIES) {
          reject(
            new DocumentMetadataStripError({
              reason: "zip_security_violation",
              format: formatLabel,
            }),
          );
          return;
        }
        if ((entry.generalPurposeBitFlag & 1) !== 0) {
          reject(
            new DocumentMetadataStripError({
              reason: "zip_security_violation",
              format: formatLabel,
            }),
          );
          return;
        }
        if (entry.compressionMethod !== ZIP_STORED && entry.compressionMethod !== ZIP_DEFLATED) {
          reject(
            new DocumentMetadataStripError({
              reason: "zip_security_violation",
              format: formatLabel,
            }),
          );
          return;
        }

        const rawName = Buffer.isBuffer(entry.fileName)
          ? entry.fileName.toString("utf8")
          : entry.fileName;
        if (!isSafeZipPath(rawName)) {
          reject(
            new DocumentMetadataStripError({
              reason: "zip_security_violation",
              format: formatLabel,
            }),
          );
          return;
        }
        const cleanName = rawName.replaceAll("\\", "/");
        const lowerName = cleanName.toLowerCase();
        if (seenLowerNames.has(lowerName)) {
          reject(
            new DocumentMetadataStripError({
              reason: "zip_security_violation",
              format: formatLabel,
            }),
          );
          return;
        }
        seenLowerNames.add(lowerName);

        if (cleanName.endsWith("/") && entry.uncompressedSize === 0) {
          zip.readEntry();
          return;
        }

        if (
          entry.uncompressedSize > ZIP_RATIO_CHECK_THRESHOLD_BYTES &&
          entry.compressedSize > 0 &&
          entry.uncompressedSize / entry.compressedSize > MAX_ZIP_COMPRESSION_RATIO
        ) {
          reject(
            new DocumentMetadataStripError({
              reason: "zip_security_violation",
              format: formatLabel,
            }),
          );
          return;
        }

        totalUncompressed += entry.uncompressedSize;
        if (totalUncompressed > MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES) {
          reject(
            new DocumentMetadataStripError({
              reason: "zip_security_violation",
              format: formatLabel,
            }),
          );
          return;
        }

        readZipStream(zip, entry, MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES)
          .then(async (data) => {
            let nextData: Uint8Array = data;
            const ext = extensionOfPath(lowerName);

            if (lowerName === "docprops/core.xml") {
              nextData = Buffer.from(
                sanitizeXmlWithSaxes(decodeXmlBuffer(data), {
                  stripElements: OOXML_CORE_STRIP_TAGS,
                }),
                "utf8",
              );
            } else if (lowerName === "docprops/app.xml") {
              nextData = Buffer.from(
                sanitizeXmlWithSaxes(decodeXmlBuffer(data), {
                  stripElements: OOXML_APP_STRIP_TAGS,
                }),
                "utf8",
              );
            } else if (
              lowerName === "docprops/custom.xml" ||
              lowerName === "docmetadata/labelinfo.xml"
            ) {
              nextData = Buffer.from(
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties"/>',
                "utf8",
              );
            } else if (lowerName === "meta.xml") {
              nextData = Buffer.from(
                sanitizeXmlWithSaxes(decodeXmlBuffer(data), {
                  stripElements: ODF_META_STRIP_TAGS,
                }),
                "utf8",
              );
            } else if (lowerName === "settings.xml") {
              nextData = Buffer.from(
                '<?xml version="1.0" encoding="UTF-8"?>\n<office:document-settings xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" office:version="1.2"/>',
                "utf8",
              );
            } else if (ext === ".opf") {
              nextData = Buffer.from(
                sanitizeXmlWithSaxes(decodeXmlBuffer(data), {
                  stripElements: EPUB_OPF_STRIP_TAGS,
                }),
                "utf8",
              );
            } else if (
              ext === ".xml" &&
              (lowerName.startsWith("word/") ||
                lowerName.startsWith("xl/") ||
                lowerName.startsWith("ppt/"))
            ) {
              nextData = Buffer.from(
                sanitizeXmlWithSaxes(decodeXmlBuffer(data), {
                  stripRsid: true,
                  stripAuthorAttrs: true,
                }),
                "utf8",
              );
            } else if (EMBEDDED_RASTER_EXTENSIONS.has(ext)) {
              nextData = await Effect.runPromise(stripImageMetadata(data));
            } else if (ext === ".svg") {
              nextData = await stripSvgMetadata(data);
            }

            extracted.set(cleanName, { name: cleanName, data: nextData });
            zip.readEntry();
          })
          .catch(reject);
      });
      zip.readEntry();
    });

    // Deterministic repack with fflate: mimetype first (uncompressed) for ODF/EPUB, rest sorted.
    const sortedNames = [...extracted.keys()].sort((a, b) => {
      if (a === "mimetype") return -1;
      if (b === "mimetype") return 1;
      return a < b ? -1 : a > b ? 1 : 0;
    });

    const zipInput: Fflate.Zippable = {};
    for (const name of sortedNames) {
      const item = extracted.get(name)!;
      const isMimetype = name === "mimetype";
      zipInput[name] = [
        item.data,
        {
          level: isMimetype ? 0 : 6,
          mtime: DETERMINISTIC_ZIP_MTIME,
          os: 0,
        },
      ];
    }

    return Fflate.zipSync(zipInput);
  } finally {
    zip.close();
  }
}

const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";

const SVG_ALLOWED_ELEMENTS = new Set([
  "svg",
  "g",
  "defs",
  "symbol",
  "use",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "textpath",
  "image",
  "clippath",
  "mask",
  "pattern",
  "lineargradient",
  "radialgradient",
  "stop",
  "filter",
  "feblend",
  "fecolormatrix",
  "fecomponenttransfer",
  "fecomposite",
  "feconvolveMatrix".toLowerCase(),
  "fediffuselighting",
  "fedisplacementmap",
  "fedistantlight",
  "fedropshadow",
  "feflood",
  "fefunca",
  "fefuncb",
  "fefuncg",
  "fefuncr",
  "fegaussianblur",
  "feimage",
  "femerge",
  "femergenode",
  "femorphology",
  "feoffset",
  "fepointlight",
  "fespecularlighting",
  "fespotlight",
  "fetile",
  "feturbulence",
  "marker",
  "switch",
  "style",
  "a",
  "view",
]);

const SVG_URI_ATTRS = new Set(["href", "src"]);
const DATA_IMAGE_URI_PATTERN = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i;

function sanitizeCssText(css: string): string {
  return css
    .replace(/@import\b[^;]*;?/gi, "")
    .replace(/url\(\s*['"]?(?!#)[^)]*\)/gi, "none")
    .replace(/expression\s*\([^)]*\)/gi, "")
    .replace(
      /(font-family\s*:\s*)([^;{}]+)/gi,
      (_match, prefix: string, value: string) => `${prefix}${neutralizeSvgFontFamilyList(value)}`,
    )
    .replace(
      /((?:^|[;{\s])font\s*:\s*)([^;{}]+)/gi,
      (_match, prefix: string, value: string) => `${prefix}${neutralizeSvgFontShorthand(value)}`,
    );
}

async function sanitizeSvgUriValue(value: string): Promise<string | null> {
  const trimmed = value.trim();
  if (trimmed.startsWith("#")) {
    return trimmed;
  }
  const dataMatch = DATA_IMAGE_URI_PATTERN.exec(trimmed);
  if (dataMatch) {
    const mime = dataMatch[1]!.toLowerCase();
    if (mime === "image/svg+xml") return null;
    const rawBytes = Buffer.from(dataMatch[2]!.replace(/\s+/g, ""), "base64");
    try {
      const stripped = await Effect.runPromise(stripImageMetadata(rawBytes));
      return `data:${mime};base64,${Buffer.from(stripped).toString("base64")}`;
    } catch {
      return null;
    }
  }
  return null;
}

async function stripSvgMetadata(input: Buffer): Promise<Uint8Array> {
  const text = decodeXmlBuffer(input);
  if (!/<(?:[A-Za-z_][\w.-]*:)?svg\b/i.test(text)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }

  // Collect sanitized tokens synchronously via saxes, then resolve embedded data:image/* URIs asynchronously.
  type SvgToken =
    | { readonly kind: "raw"; readonly value: string }
    | { readonly kind: "uriAttr"; readonly name: string; readonly value: string };

  const tokens: Array<SvgToken> = [];
  const parser = new SaxesParser({ xmlns: false });
  let skipDepth = 0;
  let inStyle = false;
  let sawUnsafe = false;

  parser.on("doctype", () => {
    sawUnsafe = true;
    throw new DocumentMetadataStripError({ reason: "unsafe_svg", format: "svg" });
  });
  parser.on("opentag", (tag) => {
    if (skipDepth > 0) {
      skipDepth += 1;
      return;
    }
    const { prefix, local } = splitQName(tag.name);
    const localLower = local.toLowerCase();
    const isSvgElement =
      (prefix === "" || prefix === "svg") && SVG_ALLOWED_ELEMENTS.has(localLower);
    if (!isSvgElement) {
      skipDepth = 1;
      return;
    }
    if (localLower === "style") inStyle = true;
    tokens.push({ kind: "raw", value: `<${local}` });
    if (localLower === "svg") {
      tokens.push({ kind: "raw", value: ` xmlns="${SVG_NS}"` });
    }
    let needsXlinkNs = false;
    const attrTokens: Array<SvgToken> = [];
    for (const [attrName, attrValue] of Object.entries(tag.attributes)) {
      const attrQName = splitQName(attrName);
      if (attrName === "xmlns" || attrQName.prefix === "xmlns") continue;
      const attrLocalLower = attrQName.local.toLowerCase();
      if (attrLocalLower.startsWith("on") || attrLocalLower.startsWith("data-")) continue;
      const allowedPrefix =
        attrQName.prefix === "" || attrQName.prefix === "xlink" || attrQName.prefix === "xml";
      if (!allowedPrefix) continue;

      const outputName =
        attrQName.prefix === "xlink"
          ? `xlink:${attrQName.local}`
          : attrQName.prefix === "xml"
            ? `xml:${attrQName.local}`
            : attrQName.local;
      if (attrQName.prefix === "xlink") needsXlinkNs = true;

      if (SVG_URI_ATTRS.has(attrLocalLower)) {
        attrTokens.push({ kind: "uriAttr", name: outputName, value: attrValue });
        continue;
      }
      const cleanVal =
        attrLocalLower === "style"
          ? sanitizeCssText(attrValue)
          : attrLocalLower === "font-family"
            ? neutralizeSvgFontFamilyList(attrValue)
            : attrLocalLower === "font"
              ? neutralizeSvgFontShorthand(attrValue)
              : attrValue;
      attrTokens.push({
        kind: "raw",
        value: ` ${outputName}="${escapeXmlAttr(cleanVal)}"`,
      });
    }
    if (needsXlinkNs) {
      tokens.push({ kind: "raw", value: ` xmlns:xlink="${XLINK_NS}"` });
    }
    tokens.push(...attrTokens);
    tokens.push({ kind: "raw", value: tag.isSelfClosing ? "/>" : ">" });
  });
  parser.on("closetag", (tag) => {
    if (skipDepth > 0) {
      skipDepth -= 1;
      return;
    }
    const { local } = splitQName(tag.name);
    if (local.toLowerCase() === "style") inStyle = false;
    if (!tag.isSelfClosing) {
      tokens.push({ kind: "raw", value: `</${local}>` });
    }
  });
  parser.on("text", (chunk: string) => {
    if (skipDepth > 0) return;
    const value = inStyle ? sanitizeCssText(chunk) : chunk;
    tokens.push({ kind: "raw", value: escapeXmlText(value) });
  });
  parser.on("error", (err: Error) => {
    throw err;
  });

  try {
    parser.write(text).close();
  } catch (error) {
    if (isDocumentMetadataStripError(error)) throw error;
    throw new DocumentMetadataStripError({
      reason: sawUnsafe ? "unsafe_svg" : "invalid_document_structure",
      format: "svg",
    });
  }

  const outputParts: Array<string> = [];
  for (const token of tokens) {
    if (token.kind === "raw") {
      outputParts.push(token.value);
    } else {
      const sanitizedUri = await sanitizeSvgUriValue(token.value);
      if (sanitizedUri !== null) {
        outputParts.push(` ${token.name}="${escapeXmlAttr(sanitizedUri)}"`);
      }
    }
  }

  const encoded = Buffer.from(outputParts.join(""), "utf8");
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
    return yield* Effect.tryPromise({
      try: () => stripPdfMetadata(buffer),
      catch: (error) =>
        isDocumentMetadataStripError(error)
          ? error
          : new DocumentMetadataStripError({
              reason: "invalid_document_structure",
              format: "pdf",
            }),
    });
  }

  if (ZIP_DOCUMENT_EXTENSIONS.has(normalizedExt) || ZIP_DOCUMENT_MIME_TYPES.has(normalizedMime)) {
    const formatLabel = normalizedExt || normalizedMime || "ooxml";
    return yield* Effect.tryPromise({
      try: () => stripZipDocumentMetadata(buffer, formatLabel),
      catch: (error) =>
        isDocumentMetadataStripError(error)
          ? error
          : new DocumentMetadataStripError({
              reason: "invalid_document_structure",
              format: formatLabel,
            }),
    });
  }

  if (normalizedMime === "image/svg+xml" || normalizedExt === ".svg") {
    return yield* Effect.tryPromise({
      try: () => stripSvgMetadata(buffer),
      catch: (error) =>
        isDocumentMetadataStripError(error)
          ? error
          : new DocumentMetadataStripError({
              reason: "invalid_document_structure",
              format: "svg",
            }),
    });
  }

  return bytes;
});
