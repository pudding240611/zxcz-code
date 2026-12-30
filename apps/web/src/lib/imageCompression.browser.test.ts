import { describe, expect, it, vi } from "vite-plus/test";

import heicUrl from "../../test/fixtures/images/photo.heic?url";
import {
  compressImageForStash,
  createComposerImageThumbnail,
  dataUrlToFile,
  prepareImageForAttachment,
  readFileAsDataUrl,
} from "./imageCompression";

async function makeImage(
  colorSpace: PredefinedColorSpace,
  fill: string,
  type: string,
  width = 2400,
  height = 1600,
): Promise<File> {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d", { colorSpace });
  if (!context) throw new Error("no 2d context");
  context.fillStyle = fill;
  context.fillRect(0, 0, width, height);
  const blob = await canvas.convertToBlob({ type, quality: 0.95 });
  return new File([blob], `shot.${type.slice(6)}`, { type, lastModified: 1_700_000_000_000 });
}

async function hasEmbeddedIccProfile(file: Blob): Promise<boolean> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 12) return false;
  const sig = view.getUint32(0);
  if (sig === 0x89504e47) {
    for (let offset = 8; offset + 8 <= bytes.length;) {
      const length = view.getUint32(offset);
      const type = view.getUint32(offset + 4);
      if (type === 0x69434350 || type === 0x63494350) return true;
      offset += 12 + length;
    }
    return false;
  }
  if (sig >>> 16 === 0xffd8) {
    const markerText = new TextDecoder("latin1").decode(bytes);
    return markerText.includes("ICC_PROFILE\0");
  }
  if (sig === 0x52494646 && view.getUint32(8) === 0x57454250) {
    for (let offset = 12; offset + 8 <= bytes.length;) {
      const type = view.getUint32(offset);
      const length = view.getUint32(offset + 4, true);
      if (type === 0x49434350) return true;
      offset += 8 + length + (length % 2);
    }
    return false;
  }
  return false;
}

describe("prepareImageForAttachment encoding", () => {
  // Main-thread canvas encodes are idle tasks and Blob reads wait behind busy frames.
  it("decodes, resizes and encodes off the main thread", async () => {
    const source = await makeImage("srgb", "#ff0000", "image/png");
    const convertToBlob = vi.spyOn(OffscreenCanvas.prototype, "convertToBlob");
    const decode = vi.spyOn(window, "createImageBitmap");
    try {
      const [result, thumbnail] = await Promise.all([
        prepareImageForAttachment(source, 20 * 1024 * 1024),
        createComposerImageThumbnail(source),
      ]);
      if (!result.ok) throw new Error(result.reason);
      expect(result.imageSize).toEqual({ width: 2000, height: 1333 });
      expect(result.file.lastModified).toBe(0);
      expect(thumbnail).toMatch(/^data:image\/png;base64,/);
      expect(convertToBlob).not.toHaveBeenCalled();
      expect(decode).not.toHaveBeenCalled();
    } finally {
      convertToBlob.mockRestore();
      decode.mockRestore();
    }
  });
});

describe("prepareImageForAttachment privacy normalization", () => {
  it.each([
    ["Display P3 PNG", "display-p3", "color(display-p3 0 1 0)", "image/png", 2400, 1600],
    ["Display P3 JPEG", "display-p3", "color(display-p3 0 1 0)", "image/jpeg", 2400, 1600],
    ["small Display P3 PNG", "display-p3", "color(display-p3 0 1 0)", "image/png", 320, 240],
    ["sRGB PNG", "srgb", "#ff0000", "image/png", 320, 240],
  ] as const)(
    "re-encodes %s through sRGB canvas, strips Display P3 ICC profile, and zeroes lastModified",
    async (_, space, fill, type, width, height) => {
      const source = await makeImage(space, fill, type, width, height);

      const result = await prepareImageForAttachment(source, 20 * 1024 * 1024);
      if (!result.ok) throw new Error(result.reason);
      expect(result.recompressed).toBe(true);
      expect(result.file.lastModified).toBe(0);
      expect(await hasEmbeddedIccProfile(result.file)).toBe(false);
    },
  );

  it("normalizes Display P3 WebP to sRGB when stashing", async () => {
    const source = await makeImage("display-p3", "color(display-p3 0 1 0)", "image/webp");
    const result = await compressImageForStash(
      source,
      (await readFileAsDataUrl(source)).length - 1,
    );
    if (!result.ok) throw new Error(result.reason);
    expect(result.image.recompressed).toBe(true);
    const stored = dataUrlToFile(result.image.dataUrl, "stash", result.image.mimeType);
    expect(stored.lastModified).toBe(0);
    expect(await hasEmbeddedIccProfile(stored)).toBe(false);
  });

  it("converts HEIC to sRGB JPEG with zeroed lastModified", async () => {
    const fixture = new Uint8Array(await (await fetch(heicUrl)).arrayBuffer());
    const result = await prepareImageForAttachment(
      new File([fixture], "photo.heic", { type: "image/heic", lastModified: 1_700_000_000_000 }),
      20 * 1024 * 1024,
    );
    if (!result.ok) throw new Error(result.reason);
    expect(result.recompressed).toBe(true);
    expect(result.file.type).toBe("image/jpeg");
    expect(result.file.lastModified).toBe(0);
    expect(await hasEmbeddedIccProfile(result.file)).toBe(false);
  });
});
