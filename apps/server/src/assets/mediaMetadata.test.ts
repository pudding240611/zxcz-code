import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  canSafelyStripMediaMime,
  mayHaveMediaMetadata,
  stripMediaMetadata,
} from "./mediaMetadata.ts";

function isoBox(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length, 0);
  header.write(type, 4, "latin1");
  return Buffer.concat([header, body]);
}

function minimalWav(extraChunks: ReadonlyArray<Buffer> = []): Buffer {
  const fmt = Buffer.alloc(24);
  fmt.write("fmt ", 0, "latin1");
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8);
  fmt.writeUInt16LE(1, 10);
  fmt.writeUInt32LE(8000, 12);
  fmt.writeUInt32LE(8000, 16);
  fmt.writeUInt16LE(1, 20);
  fmt.writeUInt16LE(8, 22);
  const data = Buffer.from([0x64, 0x61, 0x74, 0x61, 0x04, 0x00, 0x00, 0x00, 1, 2, 3, 4]);
  const body = Buffer.concat([fmt, ...extraChunks, data]);
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(4 + body.length, 4);
  header.write("WAVE", 8, "latin1");
  return Buffer.concat([header, body]);
}

describe("mediaMetadata", () => {
  it.effect("strips ID3v2 and ID3v1 tags from MP3 audio", () =>
    Effect.gen(function* () {
      const id3Payload = Buffer.from("TIT2\x00\x00\x00\x11\x00\x00Secret Voice Note", "latin1");
      const id3Header = Buffer.alloc(10);
      id3Header.write("ID3", 0, "latin1");
      id3Header[3] = 3;
      id3Header[9] = id3Payload.length;
      const audioFrame = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x11, 0x22, 0x33, 0x44]);
      const id3v1 = Buffer.alloc(128, 0);
      id3v1.write("TAGSecret Artist Name", 0, "latin1");
      const mp3 = Buffer.concat([id3Header, id3Payload, audioFrame, id3v1]);

      const stripped = yield* stripMediaMetadata(mp3, {
        mimeType: "audio/mpeg",
        extension: ".mp3",
      });
      expect(Buffer.from(stripped)).toEqual(audioFrame);
      expect(Buffer.from(stripped).toString("latin1")).not.toContain("Secret Voice Note");
      expect(Buffer.from(stripped).toString("latin1")).not.toContain("Secret Artist Name");
    }),
  );

  it.effect("strips LIST/INFO and bext metadata chunks from WAV audio", () =>
    Effect.gen(function* () {
      const listPayload = Buffer.from("INFOIART\x0c\x00\x00\x00Alice Studio", "latin1");
      const listHeader = Buffer.alloc(8);
      listHeader.write("LIST", 0, "latin1");
      listHeader.writeUInt32LE(listPayload.length, 4);
      const listChunk = Buffer.concat([listHeader, listPayload]);
      const wav = minimalWav([listChunk]);

      const stripped = yield* stripMediaMetadata(wav, {
        mimeType: "audio/wav",
        extension: ".wav",
      });
      expect(Buffer.from(stripped).toString("latin1")).not.toContain("Alice Studio");
      expect(Buffer.from(stripped).toString("latin1")).not.toContain("LIST");
      expect(Buffer.from(stripped).toString("latin1")).toContain("WAVE");
      expect(Buffer.from(stripped).toString("latin1")).toContain("data");
    }),
  );

  it.effect("strips VORBIS_COMMENT metadata blocks from FLAC audio", () =>
    Effect.gen(function* () {
      const streamInfo = Buffer.alloc(34, 0x01);
      const siHeader = Buffer.from([0x00, 0x00, 0x00, 34]);
      const comment = Buffer.from("ARTIST=Secret Musician", "latin1");
      const vcHeader = Buffer.from([0x84, 0x00, 0x00, comment.length]); // isLast=1, type=4
      const frames = Buffer.from([0xff, 0xf8, 0x01, 0x02]);
      const flac = Buffer.concat([
        Buffer.from("fLaC"),
        siHeader,
        streamInfo,
        vcHeader,
        comment,
        frames,
      ]);

      const stripped = yield* stripMediaMetadata(flac, {
        mimeType: "audio/flac",
        extension: ".flac",
      });
      const buf = Buffer.from(stripped);
      expect(buf.toString("latin1")).not.toContain("Secret Musician");
      expect(buf[4]! & 0x80).toBe(0x80); // streamInfo is now the last metadata block
    }),
  );

  it.effect("strips QuickTime ©xyz GPS and udta/meta from MOV/MP4 without shifting offsets", () =>
    Effect.gen(function* () {
      const ftyp = isoBox("ftyp", Buffer.from("qt  \x00\x00\x02\x00qt  ", "latin1"));
      const gpsAtom = isoBox("\xa9xyz", Buffer.from("+37.3346-122.0090+015.000/", "latin1"));
      const udta = isoBox("udta", gpsAtom);
      const mvhd = isoBox("mvhd", Buffer.alloc(16, 0x01));
      const moov = isoBox("moov", Buffer.concat([mvhd, udta]));
      const mdat = isoBox("mdat", Buffer.from("video-payload-bytes", "latin1"));
      const mov = Buffer.concat([ftyp, moov, mdat]);

      const stripped = yield* stripMediaMetadata(mov, {
        mimeType: "video/quicktime",
        extension: ".mov",
      });
      const buf = Buffer.from(stripped);
      expect(buf.length).toBe(mov.length);
      expect(buf.toString("latin1")).not.toContain("+37.3346-122.0090");
      expect(buf.toString("latin1")).not.toContain("udta");
      expect(buf.toString("latin1")).toContain("video-payload-bytes");
    }),
  );

  it.effect("fails closed for unsupported audio/video formats", () =>
    Effect.gen(function* () {
      expect(canSafelyStripMediaMime("audio/ogg")).toBe(false);
      expect(canSafelyStripMediaMime("audio/wav")).toBe(true);
      expect(mayHaveMediaMetadata(Buffer.from("OggS"), "audio/ogg", ".ogg")).toBe(true);

      const error = yield* Effect.flip(
        stripMediaMetadata(Buffer.from("OggS\x00\x02secret"), {
          mimeType: "audio/ogg",
          extension: ".ogg",
        }),
      );
      expect(error._tag).toBe("MediaMetadataStripError");
      expect(error.reason).toBe("unsupported_format");
    }),
  );
});
