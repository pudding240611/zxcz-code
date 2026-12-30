const SAFE_EXTENSION_RE = /^[a-z0-9]{1,10}$/;

const IMAGE_EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

function safeLowercaseAsciiExtension(name: string): string | null {
  const dotIndex = name.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === name.length - 1) return null;
  const ext = name.slice(dotIndex + 1).toLowerCase();
  return SAFE_EXTENSION_RE.test(ext) ? ext : null;
}

/** Neutralizes attachment names before upload so local filenames never leave the browser. */
export function neutralUploadAttachmentName(input: {
  readonly kind: "image" | "file";
  readonly mimeType: string;
  readonly originalName: string;
  readonly index?: number;
}): string {
  const ordinal = String(Math.max(1, input.index ?? 1)).padStart(2, "0");
  if (input.kind === "image") {
    const baseMime = input.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    const ext =
      IMAGE_EXTENSION_BY_MIME[baseMime] ?? safeLowercaseAsciiExtension(input.originalName) ?? "png";
    return `image-${ordinal}.${ext}`;
  }
  const ext = safeLowercaseAsciiExtension(input.originalName);
  return ext ? `file-${ordinal}.${ext}` : `file-${ordinal}`;
}
