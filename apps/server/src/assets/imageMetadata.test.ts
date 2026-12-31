// @effect-diagnostics nodeBuiltinImport:off
import * as NodeZlib from "node:zlib";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import sharp from "sharp";

import {
  ImageMetadataStripError,
  mayHaveImageMetadata,
  stripImageMetadata,
} from "./imageMetadata.ts";

const sourceImage = () =>
  sharp(Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 255, 255, 0]), {
    raw: { width: 3, height: 2, channels: 3 },
  });

const gps = { GPSLatitudeRef: "N", GPSLatitude: "37/1 25/1 0/1" };

function jpegSegment(marker: number, data: string) {
  const bytes = Buffer.from(data);
  const header = Buffer.from([0xff, marker, 0, 0]);
  header.writeUInt16BE(bytes.length + 2, 2);
  return Buffer.concat([header, bytes]);
}

function pngChunk(type: string, data: Buffer) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(NodeZlib.crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

function gifExtension(label: number, ...subBlocks: string[]) {
  return Buffer.concat([
    Buffer.from([0x21, label]),
    ...subBlocks.flatMap((subBlock) => [Buffer.from([subBlock.length]), Buffer.from(subBlock)]),
    Buffer.from([0]),
  ]);
}

const pixels = (bytes: Buffer) =>
  Effect.promise(() => sharp(bytes).autoOrient().raw().toBuffer({ resolveWithObject: true }));

describe("stripImageMetadata", () => {
  it.effect("keeps JPEG orientation and the pixels of a progressive image", () =>
    Effect.gen(function* () {
      const jpeg = yield* Effect.promise(() =>
        sourceImage()
          .jpeg({ progressive: true })
          .withExif({ IFD0: { Orientation: "6", Make: "Private Camera" }, IFD3: gps })
          .withMetadata({ orientation: 6 })
          .toBuffer(),
      );
      const bytes = Buffer.concat([
        jpeg.subarray(0, 2),
        jpegSegment(0xe1, "http://ns.adobe.com/xap/1.0/\0<xmp/>"),
        jpegSegment(0xed, "Photoshop 3.0\0Private IPTC"),
        jpegSegment(0xfe, "Private comment"),
        jpeg.subarray(2, -2),
        jpegSegment(0xfe, "Comment after the final scan"),
        jpeg.subarray(-2),
      ]);
      const original = yield* Effect.promise(() => sharp(bytes).metadata());
      expect(original.exif?.includes("Private Camera")).toBe(true);
      expect(
        original.exif?.includes(Buffer.from([0x25, 0x88])) ||
          original.exif?.includes(Buffer.from([0x88, 0x25])),
      ).toBe(true);
      expect(original.orientation).toBe(6);

      const stripped = yield* stripImageMetadata(bytes);
      const info = yield* Effect.promise(() => sharp(stripped).metadata());
      expect(info.orientation).toBe(6);
      expect(info.exif).toEqual(
        Buffer.concat([
          Buffer.from("Exif\0\0"),
          Buffer.from("49492a0008000000010012010300010000000600000000000000", "hex"),
        ]),
      );
      expect(info.xmp).toBeUndefined();
      for (const metadata of ["Photoshop 3.0", "Private comment", "Comment after the final scan"])
        expect(stripped.includes(metadata)).toBe(false);
      expect(yield* pixels(stripped)).toEqual(yield* pixels(bytes));
      expect(yield* stripImageMetadata(stripped)).toEqual(stripped);
    }),
  );

  it.effect("removes PNG metadata, dSIG, extension, and editor chunks via allowlist", () =>
    Effect.gen(function* () {
      const clean = yield* Effect.promise(() => sourceImage().png().toBuffer());
      const tiff = Buffer.from("49492a000800000001000f010200020000005800000000000000", "hex");
      const phys = pngChunk("pHYs", Buffer.from([0, 0, 0x0b, 0x13, 0, 0, 0x0b, 0x13, 1]));
      const bytes = Buffer.concat([
        clean.subarray(0, 33),
        phys,
        pngChunk("tEXt", Buffer.from("Location\0Private place")),
        pngChunk("iTXt", Buffer.from("Title\0\0\0\0\0Private title")),
        pngChunk(
          "zTXt",
          Buffer.concat([Buffer.from("Comment\0\0"), NodeZlib.deflateSync("Private")]),
        ),
        pngChunk("tIME", Buffer.from([7, 232, 2, 14, 3, 15, 21])),
        pngChunk("dSIG", Buffer.from("Private digital signature")),
        pngChunk("pCAL", Buffer.from("Private calibration")),
        pngChunk("prVw", Buffer.from("Private editor preview")),
        pngChunk("caNv", Buffer.from("Private canvas")),
        pngChunk("eXIf", tiff),
        clean.subarray(33),
      ]);
      const stripped = yield* stripImageMetadata(bytes);
      expect(stripped.includes("pHYs")).toBe(false);
      for (const secret of [
        "Private place",
        "Private title",
        "Private digital signature",
        "Private calibration",
        "Private editor preview",
        "Private canvas",
      ]) {
        expect(stripped.includes(secret)).toBe(false);
      }
      expect(yield* pixels(stripped)).toEqual(yield* pixels(bytes));
    }),
  );

  it.effect("strips Studio Display ICC profiles from PNG, JPEG, and WebP", () =>
    Effect.gen(function* () {
      // PNG with iCCP containing "Studio Display"
      const cleanPng = yield* Effect.promise(() => sourceImage().png().toBuffer());
      const iccPayload = Buffer.concat([
        Buffer.from("Display P3\0\0", "latin1"),
        NodeZlib.deflateSync(Buffer.from("Studio Display calibration 2026-01-01", "latin1")),
      ]);
      const pngWithIcc = Buffer.concat([
        cleanPng.subarray(0, 33),
        pngChunk("iCCP", iccPayload),
        pngChunk("sPLT", Buffer.from("SecretPalette\0\x08", "latin1")),
        cleanPng.subarray(33),
      ]);
      const strippedPng = yield* stripImageMetadata(pngWithIcc);
      expect(strippedPng.includes("iCCP")).toBe(false);
      expect(strippedPng.includes("sPLT")).toBe(false);
      expect(strippedPng.includes("sRGB")).toBe(true);
      expect(strippedPng.includes("Studio Display")).toBe(false);

      // JPEG with APP2 ICC_PROFILE\0 containing "Studio Display"
      const cleanJpeg = yield* Effect.promise(() => sourceImage().jpeg().toBuffer());
      const app2Payload = Buffer.from("ICC_PROFILE\0\x01\x01Studio Display EDID", "latin1");
      const app2Header = Buffer.alloc(4);
      app2Header[0] = 0xff;
      app2Header[1] = 0xe2;
      app2Header.writeUInt16BE(app2Payload.length + 2, 2);
      const jpegWithIcc = Buffer.concat([
        cleanJpeg.subarray(0, 2),
        app2Header,
        app2Payload,
        cleanJpeg.subarray(2),
      ]);
      const strippedJpeg = yield* stripImageMetadata(jpegWithIcc);
      expect(strippedJpeg.includes("ICC_PROFILE")).toBe(false);
      expect(strippedJpeg.includes("Studio Display")).toBe(false);

      // WebP with VP8X + ICCP chunk
      const baseWebp = yield* Effect.promise(() =>
        sourceImage()
          .ensureAlpha(0.5)
          .webp({ lossless: true })
          .withExif({ IFD0: { Make: "Test" } })
          .toBuffer(),
      );
      const iccpPayload = Buffer.from("Studio Display ICCP", "latin1");
      const iccpHeader = Buffer.alloc(8);
      iccpHeader.write("ICCP", 0, "latin1");
      iccpHeader.writeUInt32LE(iccpPayload.length, 4);
      const iccpChunk = Buffer.concat([iccpHeader, iccpPayload, Buffer.from([0])]);
      const webpWithIcc = Buffer.concat([baseWebp, iccpChunk]);
      webpWithIcc.writeUInt32LE(webpWithIcc.length - 8, 4);
      webpWithIcc[20] = (webpWithIcc[20] ?? 0) | 0x20;
      const strippedWebp = yield* stripImageMetadata(webpWithIcc);
      expect(strippedWebp.includes("ICCP")).toBe(false);
      expect(strippedWebp.includes("Studio Display")).toBe(false);
      expect(strippedWebp[20]! & 0x20).toBe(0);
    }),
  );

  it.effect("strips GIF 0x01 Plain Text extension blocks", () =>
    Effect.gen(function* () {
      const baseGif = yield* Effect.promise(() => sourceImage().gif().toBuffer());
      const plainTextExt = Buffer.concat([
        Buffer.from([0x21, 0x01, 0x0c, 0, 0, 0, 0, 1, 0, 1, 0, 1, 1, 0, 0]),
        Buffer.from([0x0c]),
        Buffer.from("Secret text!", "latin1"),
        Buffer.from([0x00]),
      ]);
      const gifWithPlainText = Buffer.concat([
        baseGif.subarray(0, baseGif.length - 1),
        plainTextExt,
        Buffer.from([0x3b]),
      ]);
      const stripped = yield* stripImageMetadata(gifWithPlainText);
      expect(stripped.includes("Secret text!")).toBe(false);
    }),
  );

  it.effect("removes WebP Exif, XMP, unknown chunks, and trailing bytes after RIFF size", () =>
    Effect.gen(function* () {
      const base = yield* Effect.promise(() =>
        sourceImage()
          .ensureAlpha(0.5)
          .webp({ lossless: true })
          .withExif({ IFD0: { Make: "Private Camera" }, IFD3: gps })
          .withXmp("<x:xmpmeta xmlns:x='adobe:ns:meta/'>Private</x:xmpmeta>")
          .toBuffer(),
      );
      expect(base.toString("latin1", 12, 16)).toBe("VP8X");
      expect(base[20]! & 0x1c).toBe(0x1c);

      const unknownPayload = Buffer.from("Private unknown chunk");
      const unknownHeader = Buffer.alloc(8);
      unknownHeader.write("JUNK");
      unknownHeader.writeUInt32LE(unknownPayload.length, 4);
      const unknownChunk = Buffer.concat([
        unknownHeader,
        unknownPayload,
        unknownPayload.length % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0),
      ]);
      const withUnknown = Buffer.concat([base, unknownChunk]);
      withUnknown.writeUInt32LE(withUnknown.length - 8, 4);
      const withTrailer = Buffer.concat([withUnknown, Buffer.from("TRAILING_SECRET_PAYLOAD")]);

      const stripped = yield* stripImageMetadata(withTrailer);
      const info = yield* Effect.promise(() => sharp(stripped).metadata());
      expect(info.exif).toBeUndefined();
      expect(info.xmp).toBeUndefined();
      expect(stripped.includes("Private Camera")).toBe(false);
      expect(stripped.includes("Private unknown chunk")).toBe(false);
      expect(stripped.includes("TRAILING_SECRET_PAYLOAD")).toBe(false);
      expect(stripped.readUInt32LE(4)).toBe(stripped.length - 8);
      expect(stripped[20]).toBe(base[20]! & ~0x0c);
      expect(yield* pixels(stripped)).toEqual(yield* pixels(base));
      expect(yield* stripImageMetadata(stripped)).toEqual(stripped);
    }),
  );

  it.effect.each(["png", "webp"] as const)(
    "keeps %s orientation without camera metadata",
    (format) =>
      Effect.gen(function* () {
        const image = sourceImage();
        const bytes = yield* Effect.promise(() =>
          image[format]()
            .withExif({ IFD0: { Make: "Private Camera" } })
            .withMetadata({ orientation: 8 })
            .toBuffer(),
        );
        const stripped = yield* stripImageMetadata(bytes);
        expect(stripped.includes("Private Camera")).toBe(false);
        expect((yield* Effect.promise(() => sharp(stripped).metadata())).orientation).toBe(8);
        expect(yield* pixels(stripped)).toEqual(yield* pixels(bytes));
        expect(yield* stripImageMetadata(stripped)).toEqual(stripped);
      }),
  );

  it.effect("removes GIF comments and application metadata and preserves animation controls", () =>
    Effect.gen(function* () {
      const clean = yield* Effect.promise(() => sourceImage().gif().toBuffer());
      const loop = gifExtension(0xff, "NETSCAPE2.0", "\x01\x00\x00");
      const bytes = Buffer.concat([
        clean.subarray(0, -1),
        loop,
        gifExtension(0xfe, "Private comment"),
        gifExtension(0xff, "XMP DataXMP", "Private metadata"),
        clean.subarray(-1),
      ]);
      const stripped = yield* stripImageMetadata(bytes);
      expect(stripped).toEqual(Buffer.concat([clean.subarray(0, -1), loop, clean.subarray(-1)]));
      expect(yield* pixels(stripped)).toEqual(yield* pixels(bytes));
    }),
  );

  it.effect.each([false, true])(
    "removes AVIF/ISOBMFF Exif, GPS, XMP, and UUID boxes (alpha: %s)",
    (withAlpha) =>
      Effect.gen(function* () {
        const base = withAlpha ? sourceImage().ensureAlpha(0.5) : sourceImage();
        const avif = yield* Effect.promise(() =>
          base
            .avif()
            .withExif({ IFD0: { Make: "Private Camera" }, IFD3: gps })
            .withXmp("<x:xmpmeta xmlns:x='adobe:ns:meta/'>Private XMP</x:xmpmeta>")
            .toBuffer(),
        );
        const uuidPayload = Buffer.concat([Buffer.alloc(16, 0xaa), Buffer.from("Private UUID")]);
        const uuidBox = Buffer.alloc(8 + uuidPayload.length);
        uuidBox.writeUInt32BE(uuidBox.length, 0);
        uuidBox.write("uuid", 4);
        uuidPayload.copy(uuidBox, 8);
        const bytes = Buffer.concat([avif, uuidBox]);

        expect(
          mayHaveImageMetadata(bytes.subarray(0, 32), "application/octet-stream", ".bin"),
        ).toBe(true);
        const stripped = yield* stripImageMetadata(bytes);
        const info = yield* Effect.promise(() => sharp(stripped).metadata());
        expect(info.exif).toBeUndefined();
        expect(info.xmp).toBeUndefined();
        expect(info.hasAlpha).toBe(withAlpha);
        for (const secret of ["Private Camera", "Private XMP", "Private UUID"]) {
          expect(stripped.includes(secret)).toBe(false);
        }
        expect(yield* pixels(stripped)).toEqual(yield* pixels(avif));
        expect(yield* stripImageMetadata(stripped)).toEqual(stripped);
      }),
  );

  it.effect("fails closed for unknown, unsupported, or structurally corrupt images", () =>
    Effect.gen(function* () {
      const avif = yield* Effect.promise(() => sourceImage().avif().toBuffer());
      const moovBox = Buffer.alloc(16);
      moovBox.writeUInt32BE(16, 0);
      moovBox.write("moov", 4);
      const tiffHeader = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
      expect(mayHaveImageMetadata(tiffHeader, "application/octet-stream", ".bin")).toBe(true);
      expect(mayHaveImageMetadata(Buffer.from("<svg/>"), "image/svg+xml", ".svg")).toBe(false);

      for (const [bytes, expectedReason] of [
        [Buffer.from("unknown format"), "unsupported_format"],
        [tiffHeader, "unsupported_format"],
        [
          (yield* Effect.promise(() => sourceImage().jpeg().toBuffer())).subarray(0, -1),
          "invalid_image_structure",
        ],
        [
          (yield* Effect.promise(() => sourceImage().png().toBuffer())).subarray(0, -1),
          "invalid_image_structure",
        ],
        [
          (yield* Effect.promise(() => sourceImage().webp().toBuffer())).subarray(0, -1),
          "invalid_image_structure",
        ],
        [
          (yield* Effect.promise(() => sourceImage().gif().toBuffer())).subarray(0, -1),
          "invalid_image_structure",
        ],
        [avif.subarray(0, -1), "invalid_image_structure"],
        [Buffer.concat([avif, moovBox]), "invalid_image_structure"],
      ] as const) {
        const exit = yield* Effect.exit(stripImageMetadata(bytes));
        expect(Exit.isFailure(exit)).toBe(true);
        const error = yield* Effect.flip(stripImageMetadata(bytes));
        expect(error).toBeInstanceOf(ImageMetadataStripError);
        expect(error.reason).toBe(expectedReason);
      }
    }),
  );

  it.effect(
    "rejects zero-stride iloc extent amplification and handles dense extents in bounded time",
    () =>
      Effect.gen(function* () {
        const makeBox = (type: string, body: Buffer) => {
          const header = Buffer.alloc(8);
          header.writeUInt32BE(8 + body.length, 0);
          header.write(type, 4, "latin1");
          return Buffer.concat([header, body]);
        };
        const makeFullBox = (type: string, version: number, body: Buffer) => {
          const vf = Buffer.alloc(4);
          vf[0] = version;
          return makeBox(type, Buffer.concat([vf, body]));
        };

        const ftyp = makeBox("ftyp", Buffer.from("avif\0\0\0\0mif1avif", "latin1"));
        const hdlr = makeFullBox(
          "hdlr",
          0,
          Buffer.from("\0\0\0\0pict\0\0\0\0\0\0\0\0\0\0\0\0\0", "latin1"),
        );
        const pitm = makeFullBox("pitm", 0, Buffer.from([0x00, 0x01]));
        const iinf = makeFullBox("iinf", 0, Buffer.from([0x00, 0x00]));

        // 4,000 zero-stride iloc items each claiming 0xFFFF extents (would loop 262M times unbounded).
        const itemCount = 4_000;
        const ilocBody = Buffer.alloc(4 + itemCount * 6);
        ilocBody[0] = 0x00; // offset_size=0, length_size=0
        ilocBody[1] = 0x00; // base_offset_size=0, reserved=0
        ilocBody.writeUInt16BE(itemCount, 2);
        for (let i = 0; i < itemCount; i++) {
          const off = 4 + i * 6;
          ilocBody.writeUInt16BE(i + 1, off);
          ilocBody.writeUInt16BE(0, off + 2);
          ilocBody.writeUInt16BE(0xffff, off + 4);
        }
        const iloc = makeFullBox("iloc", 0, ilocBody);
        const meta = makeFullBox("meta", 0, Buffer.concat([hdlr, pitm, iinf, iloc]));
        const crafted = Buffer.concat([ftyp, meta]);

        const error = yield* Effect.flip(stripImageMetadata(crafted));
        expect(error).toBeInstanceOf(ImageMetadataStripError);
        expect(error.reason).toBe("invalid_image_structure");
      }),
  );
});
