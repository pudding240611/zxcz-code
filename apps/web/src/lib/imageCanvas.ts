import { fitImageAttachmentSize } from "@t3tools/client-runtime/image-attachment-size";

// Canvas work shared by the main thread and imageCompression.worker.ts, so it imports no UI code.

export const MAX_IMAGE_METADATA_BYTES = 1024 * 1024;
export const IMAGE_CANVAS_COLOR_SPACE: PredefinedColorSpace = "srgb";

export type ImageSize = { width: number; height: number };

export type EncodeCanvas = (
  canvas: OffscreenCanvas | HTMLCanvasElement,
  colorSpace: PredefinedColorSpace,
  quality: number,
  mimeType: string,
) => Promise<Blob | null>;

export interface Canvas2D {
  canvas: OffscreenCanvas | HTMLCanvasElement;
  context: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
}

/** Explicitly drops backing-store memory (especially Safari GPU canvas buffers). */
export function releaseCanvas(canvas: OffscreenCanvas | HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
}

export function createCanvas(
  width: number,
  height: number,
  _colorSpace: PredefinedColorSpace = IMAGE_CANVAS_COLOR_SPACE,
): Canvas2D | null {
  if (typeof OffscreenCanvas === "function") {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d", { colorSpace: IMAGE_CANVAS_COLOR_SPACE });
    if (!context) return null;
    return { canvas, context };
  }
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { colorSpace: IMAGE_CANVAS_COLOR_SPACE });
  if (!context) return null;
  return { canvas, context };
}

const JPEG_ICC_PREFIX = [
  0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0x00,
] as const;

function hasBytesAt(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  if (offset + expected.length > bytes.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (bytes[offset + i] !== expected[i]) return false;
  }
  return true;
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function stripJpegIccProfile(bytes: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const kept: Uint8Array[] = [bytes.subarray(0, 2)];
  let offset = 2;
  let removed = false;

  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const markerStart = offset;
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) return null;
    const marker = bytes[offset]!;
    offset += 1;

    // SOS or EOI: keep the remainder (entropy stream + EOI) verbatim.
    if (marker === 0xda || marker === 0xd9) {
      kept.push(bytes.subarray(markerStart));
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      kept.push(bytes.subarray(markerStart, offset));
      continue;
    }
    if (offset + 2 > bytes.length) return null;
    const segLen = (bytes[offset]! << 8) | bytes[offset + 1]!;
    const segEnd = offset + segLen;
    if (segLen < 2 || segEnd > bytes.length) return null;

    if (marker === 0xe2 && segLen >= 14 && hasBytesAt(bytes, offset + 2, JPEG_ICC_PREFIX)) {
      removed = true;
    } else {
      kept.push(bytes.subarray(markerStart, segEnd));
    }
    offset = segEnd;
  }

  return removed ? concatChunks(kept) : null;
}

function stripWebpIccProfile(bytes: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (bytes.length < 12) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57454250) return null;
  const riffSize = view.getUint32(4, true);
  const riffEnd = Math.min(bytes.length, 8 + riffSize);

  const kept: Uint8Array[] = [];
  let offset = 12;
  let removed = false;

  while (offset + 8 <= riffEnd) {
    const fourcc = view.getUint32(offset);
    const chunkSize = view.getUint32(offset + 4, true);
    const paddedEnd = offset + 8 + chunkSize + (chunkSize % 2);
    if (paddedEnd > riffEnd) return null;

    if (fourcc === 0x49434350) {
      removed = true;
    } else if (fourcc === 0x56503858 && chunkSize === 10) {
      const vp8x = bytes.slice(offset, paddedEnd);
      // Clear ICCP feature flag (bit 5 = 0x20) in VP8X payload byte 0.
      vp8x[8] = vp8x[8]! & ~0x20;
      kept.push(vp8x);
    } else {
      kept.push(bytes.subarray(offset, paddedEnd));
    }
    offset = paddedEnd;
  }

  if (!removed) return null;
  const bodyLength = 4 + kept.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const header = new Uint8Array(12);
  const headerView = new DataView(header.buffer);
  headerView.setUint32(0, 0x52494646);
  headerView.setUint32(4, bodyLength, true);
  headerView.setUint32(8, 0x57454250);
  return concatChunks([header, ...kept]);
}

/** Strips encoder-injected ICC profiles (e.g. Chromium Skia sRGB ICC in JPEG APP2 / WebP ICCP). */
export function stripEncodedImageIccProfile(
  bytes: Uint8Array,
  mimeType: string,
): Uint8Array<ArrayBuffer> | null {
  if (mimeType === "image/jpeg") return stripJpegIccProfile(bytes);
  if (mimeType === "image/webp") return stripWebpIccProfile(bytes);
  return null;
}

export const encodeCanvasOnThisThread: EncodeCanvas = async (
  canvas,
  _colorSpace,
  quality,
  mimeType,
) => {
  let blob: Blob | null;
  if (typeof HTMLCanvasElement !== "undefined" && canvas instanceof HTMLCanvasElement) {
    blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mimeType, quality));
  } else {
    blob = await (canvas as OffscreenCanvas).convertToBlob({ type: mimeType, quality });
  }
  if (blob?.type !== mimeType) return null;
  if (mimeType === "image/jpeg" || mimeType === "image/webp") {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const stripped = stripEncodedImageIccProfile(bytes, mimeType);
    if (stripped) return new Blob([stripped], { type: mimeType });
  }
  return blob;
};

/**
 * Always re-encodes static images through an sRGB canvas (stripping EXIF/ICC/Display-P3 profiles
 * and baking orientation) and downscales when exceeding the max edge.
 */
export async function fitImageToMaxEdge(
  file: Blob,
  mimeType: string,
  quality: number,
  encode: EncodeCanvas,
): Promise<{ blob: Blob; mimeType: string; imageSize: ImageSize } | null> {
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  try {
    const imageSize = fitImageAttachmentSize(bitmap) ?? {
      width: bitmap.width,
      height: bitmap.height,
    };
    const target = createCanvas(imageSize.width, imageSize.height);
    if (!target) return null;
    try {
      if (mimeType === "image/jpeg") {
        target.context.fillStyle = "#ffffff";
        target.context.fillRect(0, 0, imageSize.width, imageSize.height);
      }
      target.context.imageSmoothingQuality = "high";
      target.context.drawImage(bitmap, 0, 0, imageSize.width, imageSize.height);
      const blob = await encode(target.canvas, IMAGE_CANVAS_COLOR_SPACE, quality, mimeType);
      if (blob) return { blob, mimeType, imageSize };
      if (mimeType === "image/webp") {
        const pngFallback = await encode(target.canvas, IMAGE_CANVAS_COLOR_SPACE, 1, "image/png");
        if (pngFallback) return { blob: pngFallback, mimeType: "image/png", imageSize };
      }
      return null;
    } finally {
      releaseCanvas(target.canvas);
    }
  } finally {
    bitmap.close();
  }
}

export async function renderThumbnailFromBitmap(
  bitmap: ImageBitmap,
  encode: EncodeCanvas,
): Promise<Blob | null> {
  const side = Math.min(bitmap.width, bitmap.height);
  if (side <= 0) return null;
  const dimension = Math.min(256, side);
  const surface = createCanvas(dimension, dimension);
  if (!surface) return null;
  try {
    surface.context.drawImage(
      bitmap,
      (bitmap.width - side) / 2,
      (bitmap.height - side) / 2,
      side,
      side,
      0,
      0,
      dimension,
      dimension,
    );
    return await encode(surface.canvas, IMAGE_CANVAS_COLOR_SPACE, 1, "image/png");
  } finally {
    releaseCanvas(surface.canvas);
  }
}

export async function renderThumbnail(file: Blob, encode: EncodeCanvas): Promise<Blob | null> {
  const bitmap = await createImageBitmap(file);
  try {
    return await renderThumbnailFromBitmap(bitmap, encode);
  } finally {
    bitmap.close();
  }
}
