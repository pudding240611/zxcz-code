import { isSvgAttachment } from "@t3tools/shared/image";

import { attachmentFileExtension } from "../attachmentStore.ts";
import { inferImageExtension } from "../imageMime.ts";

const DOCUMENT_FILE_EXTENSIONS = new Set([
  ".doc",
  ".docx",
  ".epub",
  ".key",
  ".numbers",
  ".odp",
  ".ods",
  ".odt",
  ".pages",
  ".ppt",
  ".pptx",
  ".rtf",
  ".xls",
  ".xlsx",
]);

const FILE_EXTENSION_BY_MIME_TYPE: Record<string, string> = {
  "application/epub+zip": ".epub",
  "application/json": ".json",
  "application/ld+json": ".json",
  "application/msword": ".doc",
  "application/pdf": ".pdf",
  "application/rtf": ".rtf",
  "application/vnd.ms-excel": ".xls",
  "application/vnd.ms-powerpoint": ".ppt",
  "application/vnd.oasis.opendocument.presentation": ".odp",
  "application/vnd.oasis.opendocument.spreadsheet": ".ods",
  "application/vnd.oasis.opendocument.text": ".odt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/x-ipynb+json": ".ipynb",
  "application/xml": ".xml",
  "application/yaml": ".yaml",
  "application/zip": ".zip",
  "audio/aac": ".aac",
  "audio/flac": ".flac",
  "audio/m4a": ".m4a",
  "audio/mp3": ".mp3",
  "audio/mp4": ".m4a",
  "audio/mpeg": ".mp3",
  "audio/ogg": ".ogg",
  "audio/wav": ".wav",
  "audio/webm": ".webm",
  "audio/x-m4a": ".m4a",
  "audio/x-wav": ".wav",
  "image/svg+xml": ".svg",
  "text/csv": ".csv",
  "text/html": ".html",
  "text/markdown": ".md",
  "text/plain": ".txt",
  "text/rtf": ".rtf",
  "text/tab-separated-values": ".tsv",
  "text/xml": ".xml",
};

function normalizeMimeType(mimeType: string): string {
  return mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function formatAttachmentIndex(index: number | undefined): string {
  const normalized =
    typeof index === "number" && Number.isFinite(index) && index >= 1 ? Math.floor(index) : 1;
  return String(normalized).padStart(2, "0");
}

function safeFileExtension(input: {
  readonly mimeType: string;
  readonly fileName?: string | undefined;
}): string {
  const normalizedMime = normalizeMimeType(input.mimeType);
  if (
    isSvgAttachment({
      mimeType: normalizedMime,
      name: input.fileName ?? "",
    })
  ) {
    return ".svg";
  }

  const fromName = input.fileName ? attachmentFileExtension(input.fileName) : ".bin";
  if (fromName !== ".bin") {
    return fromName;
  }

  const hasExplicitBinExtension = /\.bin$/i.test((input.fileName ?? "").trim());
  if (!hasExplicitBinExtension && Object.hasOwn(FILE_EXTENSION_BY_MIME_TYPE, normalizedMime)) {
    return FILE_EXTENSION_BY_MIME_TYPE[normalizedMime]!;
  }

  return ".bin";
}

export function neutralizeAttachmentFilename(input: {
  readonly type: "image" | "file" | (string & {});
  readonly mimeType: string;
  readonly fileName?: string | undefined;
  readonly index?: number | undefined;
}): string {
  const suffix = formatAttachmentIndex(input.index);
  const normalizedMime = normalizeMimeType(input.mimeType);
  if (input.type === "image") {
    const extension = inferImageExtension({
      mimeType: normalizedMime,
      ...(input.fileName !== undefined ? { fileName: input.fileName } : {}),
    });
    return `image-${suffix}${extension}`;
  }

  const extension = safeFileExtension({
    mimeType: normalizedMime,
    fileName: input.fileName,
  });
  const prefix = DOCUMENT_FILE_EXTENSIONS.has(extension) ? "document" : "file";
  return `${prefix}-${suffix}${extension}`;
}
