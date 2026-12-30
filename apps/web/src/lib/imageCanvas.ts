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
  return blob?.type === mimeType ? blob : null;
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
