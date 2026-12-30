import * as AssetSigner from "./AssetSigner.ts";
import * as DocumentText from "../provider/DocumentText.ts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ChatAttachmentId, MessageId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import sharp from "sharp";

import { pendingAttachmentSizePath } from "../attachmentStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { base64UrlEncode } from "../auth/utils.ts";
import * as ServerConfig from "../config.ts";
import { layerAttachmentUploadRoute } from "../http.ts";
import {
  claimPendingAttachments,
  releaseClaimedAttachments,
} from "../orchestration-v2/AttachmentClaims.ts";
import {
  ATTACHMENT_UPLOAD_ROUTE_PREFIX,
  deletePendingAttachment,
  issueAttachmentUploadUrl,
  persistChatAttachments,
  storeAttachmentUpload,
  validateAttachmentUploadToken,
} from "./AttachmentUpload.ts";

const layerTest = AssetSigner.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-attachment-upload-" })),
  Layer.provideMerge(
    DocumentText.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);

const uploadInput = {
  name: "screenshot.png",
  mimeType: "image/png",
  sizeBytes: 6,
} as const;

const LegacyAttachmentUploadClaims = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("attachment-upload"),
  attachmentId: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  expiresAt: Schema.Number,
});
const encodeLegacyAttachmentUploadClaims = Schema.encodeEffect(
  Schema.fromJsonString(LegacyAttachmentUploadClaims),
);

const jpegWithMetadata = (make: string, background = "#f00000") =>
  sharp({ create: { width: 3, height: 2, channels: 3, background } })
    .jpeg()
    .withExif({ IFD0: { Make: make }, IFD3: { GPSLatitudeRef: "N" } })
    .toBuffer();

describe("AttachmentUpload", () => {
  it.live("sanitizes the signed HTTP upload before writing and claims it at its stored size", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const context = yield* Effect.context<
        Effect.Services<ReturnType<typeof storeAttachmentUpload>> | AssetSigner.AssetSigner
      >();
      const { handler } = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(layerAttachmentUploadRoute, { disableLogger: true }),
        ),
        ({ dispose }) => Effect.promise(dispose),
      );
      const raw = yield* Effect.promise(() => jpegWithMetadata("Private Camera"));
      const retry = yield* Effect.promise(() => jpegWithMetadata("Another Camera"));
      const differentPixels = yield* Effect.promise(() =>
        jpegWithMetadata("Another Camera", "#0000f0"),
      );
      expect(retry.length).toBe(raw.length);
      expect(differentPixels.length).toBe(raw.length);

      for (const input of [
        { name: "photo.jpg", mimeType: "image/jpeg" },
        { type: "file", name: "photo.bin", mimeType: "application/octet-stream" },
      ] as const) {
        const issued = yield* issueAttachmentUploadUrl({ ...input, sizeBytes: raw.length });
        const post = (body: Buffer) =>
          Effect.promise(() =>
            handler(
              new Request(`http://localhost${issued.relativeUrl}`, {
                method: "POST",
                body: new Uint8Array(body),
              }),
              context,
            ),
          );
        expect((yield* post(raw.subarray(0, -1))).status).toBe(400);
        expect((yield* post(raw)).status).toBe(204);
        expect((yield* post(retry)).status).toBe(204);
        expect((yield* post(differentPixels)).status).toBe(409);

        const pendingPath = NodePath.join(
          attachmentsDir,
          `${issued.attachmentId}${NodePath.extname(input.name)}`,
        );
        const stored = yield* fs.readFile(pendingPath);
        expect(stored.byteLength).toBeLessThan(raw.length);
        expect((yield* Effect.promise(() => sharp(stored).metadata())).exif).toBeUndefined();
        const claim = (sizeBytes: number) =>
          claimPendingAttachments({
            threadId: "image-thread",
            attachments: [
              {
                ...input,
                type: "type" in input ? input.type : "image",
                id: ChatAttachmentId.make(issued.attachmentId),
                sizeBytes,
              },
            ],
          });
        const claimed = yield* claim(raw.length);
        expect(claimed.attachments[0]?.sizeBytes).toBe(stored.byteLength);
        expect(yield* fs.readFile(claimed.claimedPaths[0]!)).toEqual(stored);
        expect((yield* Effect.flip(claim(stored.byteLength))).message).toContain(
          "stored size does not match",
        );
        yield* deletePendingAttachment(issued.attachmentId);
        expect(yield* fs.exists(pendingAttachmentSizePath(pendingPath))).toBe(false);
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("uses the stripped bytes for the inline RPC attachment id and size", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const persist = Effect.fnUntraced(function* (make: string) {
        const raw = yield* Effect.promise(() => jpegWithMetadata(make));
        const [attachment] = yield* persistChatAttachments({
          threadId: ThreadId.make("inline-images"),
          messageId: MessageId.make("image-message"),
          attachments: [
            {
              type: "image",
              name: "photo.jpg",
              mimeType: "image/jpeg",
              sizeBytes: raw.length,
              dataUrl: `data:image/jpeg;base64,${raw.toString("base64")}`,
            },
          ],
        });
        expect(attachment!.sizeBytes).toBeLessThan(raw.length);
        return attachment!;
      });
      const attachment = yield* persist("Private Camera");
      expect(yield* persist("Another Camera")).toEqual(attachment);
      const bytes = yield* fs.readFile(NodePath.join(attachmentsDir, `${attachment.id}.jpg`));
      expect(bytes.byteLength).toBe(attachment.sizeBytes);
      expect((yield* Effect.promise(() => sharp(bytes).metadata())).exif).toBeUndefined();
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([false, true])(
    "persists and replays immutable uploads (hard links unsupported: %s)",
    (unsupported) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const store = (claims: Parameters<typeof storeAttachmentUpload>[0], bytes: Uint8Array) =>
          storeAttachmentUpload(claims, bytes).pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              unsupported
                ? {
                    ...fileSystem,
                    link: () =>
                      Effect.fail(
                        PlatformError.systemError({
                          _tag: "Unknown",
                          module: "FileSystem",
                          method: "link",
                        }),
                      ),
                  }
                : fileSystem,
            ),
          );
        const bytes = new TextEncoder().encode(
          JSON.stringify({
            cells: [{ cell_type: "markdown", source: ["# Cargo\n", "Violet crates: 19"] }],
          }),
        );
        const issued = yield* issueAttachmentUploadUrl({
          type: "file",
          name: "cargo.ipynb",
          mimeType: "application/x-ipynb+json",
          sizeBytes: bytes.length,
        });
        const claims = yield* validateAttachmentUploadToken(
          issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
        );
        if (!claims) throw new Error("Expected upload claims");
        expect(yield* store(claims, bytes)).toEqual({ ok: true });
        expect(yield* store(claims, bytes)).toEqual({ ok: true });
        const path = NodePath.join(config.attachmentsDir, `${issued.attachmentId}.ipynb`);
        expect(NodeFS.readFileSync(`${path}.txt`, "utf8")).toContain("Violet crates: 19");
        const replacement = new TextEncoder().encode(
          new TextDecoder().decode(bytes).replace("Violet crates: 19", "Violet crates: 28"),
        );
        expect(yield* store(claims, replacement)).toMatchObject({
          ok: false,
          status: 409,
        });
        expect(NodeFS.readFileSync(path)).toEqual(Buffer.from(bytes));
        expect(NodeFS.readFileSync(`${path}.txt`, "utf8")).toContain("Violet crates: 19");
        const claimed = yield* claimPendingAttachments({
          threadId: "document-thread",
          attachments: [
            {
              type: "file",
              id: ChatAttachmentId.make(issued.attachmentId),
              name: claims.name,
              mimeType: claims.mimeType,
              sizeBytes: bytes.length,
            },
          ],
        });
        expect(claimed.claimedPaths).toHaveLength(2);
        expect(NodeFS.readFileSync(claimed.claimedPaths[1]!, "utf8")).toContain(
          "Violet crates: 19",
        );
        yield* deletePendingAttachment(issued.attachmentId);
        expect(NodeFS.existsSync(path)).toBe(false);
        expect(NodeFS.existsSync(`${path}.txt`)).toBe(false);
        expect(NodeFS.existsSync(claimed.claimedPaths[1]!)).toBe(true);
        yield* releaseClaimedAttachments(claimed.claimedPaths);
        expect(NodeFS.existsSync(claimed.claimedPaths[1]!)).toBe(false);
      }).pipe(Effect.provide(layerTest)),
  );
  it.effect("rejects tampered and malformed upload tokens", () =>
    Effect.gen(function* () {
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const [payload, signature] = token.split(".");

      expect(yield* validateAttachmentUploadToken(`${payload}x.${signature}`)).toBeNull();
      expect(yield* validateAttachmentUploadToken(`${token}.extra`)).toBeNull();
      expect(yield* validateAttachmentUploadToken("garbage")).toBeNull();
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("accepts unexpired image upload tokens issued before file support", () =>
    Effect.gen(function* () {
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      const signer = yield* AssetSigner.AssetSigner;
      const encodedPayload = base64UrlEncode(
        yield* encodeLegacyAttachmentUploadClaims({
          version: 1,
          kind: "attachment-upload",
          attachmentId: issued.attachmentId,
          name: uploadInput.name,
          mimeType: uploadInput.mimeType,
          sizeBytes: uploadInput.sizeBytes,
          expiresAt: issued.expiresAt,
        }),
      );
      const legacyToken = `${encodedPayload}.${yield* signer.sign(encodedPayload)}`;

      expect(yield* validateAttachmentUploadToken(legacyToken)).toMatchObject({
        type: "image",
        attachmentId: issued.attachmentId,
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stores the expected bytes without leaving temporary files", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const validPng = yield* Effect.promise(() =>
        sharp({ create: { width: 1, height: 1, channels: 3, background: "#ffffff" } })
          .png()
          .toBuffer(),
      );
      const issued = yield* issueAttachmentUploadUrl({
        ...uploadInput,
        sizeBytes: validPng.byteLength,
      });
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const claims = yield* validateAttachmentUploadToken(token);
      if (!claims) {
        throw new Error("Expected valid upload claims.");
      }

      expect(yield* storeAttachmentUpload(claims, new Uint8Array([1, 2, 3]))).toMatchObject({
        ok: false,
        status: 400,
      });
      expect(yield* storeAttachmentUpload(claims, new Uint8Array(validPng))).toEqual({ ok: true });
      expect(
        NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${issued.attachmentId}.png`)),
      ).toBe(true);
      expect(
        NodeFS.readdirSync(config.attachmentsDir).filter((entry) => entry.endsWith(".part")),
      ).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "rejects corrupt or unsanitizable images on HTTP upload and inline RPC without storing bytes",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const truncatedJpeg = (yield* Effect.promise(() =>
          jpegWithMetadata("Private Camera"),
        )).subarray(0, -1);
        const issued = yield* issueAttachmentUploadUrl({
          name: "corrupt.jpg",
          mimeType: "image/jpeg",
          sizeBytes: truncatedJpeg.byteLength,
        });
        const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
        const claims = yield* validateAttachmentUploadToken(token);
        if (!claims) throw new Error("Expected valid upload claims.");

        expect(yield* storeAttachmentUpload(claims, new Uint8Array(truncatedJpeg))).toMatchObject({
          ok: false,
          status: 422,
        });
        expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([]);

        const inlineError = yield* Effect.flip(
          persistChatAttachments({
            threadId: ThreadId.make("inline-corrupt"),
            messageId: MessageId.make("corrupt-message"),
            attachments: [
              {
                type: "image",
                name: "corrupt.jpg",
                mimeType: "image/jpeg",
                sizeBytes: truncatedJpeg.byteLength,
                dataUrl: `data:image/jpeg;base64,${truncatedJpeg.toString("base64")}`,
              },
            ],
          }),
        );
        expect(inlineError.message).toContain("could not be sanitized");
        expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([]);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("streams generic files to a path with their original extension", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const issued = yield* issueAttachmentUploadUrl({
        type: "file",
        name: "report.PDF",
        mimeType: "application/pdf",
        sizeBytes: 6,
      });
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const claims = yield* validateAttachmentUploadToken(token);
      if (!claims) {
        throw new Error("Expected valid upload claims.");
      }

      expect(
        yield* storeAttachmentUpload(
          claims,
          Stream.make(new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])),
        ),
      ).toEqual({ ok: true });
      expect(issued.attachmentId).toMatch(/-pdf$/);
      expect(
        NodeFS.readFileSync(NodePath.join(config.attachmentsDir, `${issued.attachmentId}.pdf`)),
      ).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));

      yield* deletePendingAttachment(issued.attachmentId);
      expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("strips PDF /Info and XMP metadata and neutralizes filenames on upload", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const pdfBytes = Buffer.from(
        "%PDF-1.7\n1 0 obj\n<< /Author (Alice Smith) /Creator (macOS Quartz PDFContext) /CreationDate (D:20261230100500+08'00') >>\nendobj\n" +
          "2 0 obj\n<< /Length 73 >>\nstream\n<x:xmpmeta><dc:creator>Alice Smith</dc:creator></x:xmpmeta>\nendstream\nendobj\n%%EOF\n",
        "latin1",
      );
      const issued = yield* issueAttachmentUploadUrl({
        type: "file",
        name: "2026年度薪酬方案_终稿.PDF",
        mimeType: "application/pdf",
        sizeBytes: pdfBytes.length,
      });
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const claims = yield* validateAttachmentUploadToken(token);
      if (!claims) throw new Error("Expected valid PDF upload claims.");
      expect(claims.name).toBe("file-01.pdf");
      expect(yield* storeAttachmentUpload(claims, new Uint8Array(pdfBytes))).toEqual({ ok: true });

      const stored = NodeFS.readFileSync(
        NodePath.join(config.attachmentsDir, `${issued.attachmentId}.pdf`),
      );
      expect(stored.byteLength).toBe(pdfBytes.byteLength);
      const text = stored.toString("latin1");
      expect(text).not.toContain("Alice Smith");
      expect(text).not.toContain("macOS Quartz PDFContext");
      expect(text).not.toContain("20261230100500");
      expect(text).not.toContain("<x:xmpmeta>");
      yield* deletePendingAttachment(issued.attachmentId);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stores MIME-identified SVG files with a previewable signed extension", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const bytes = new TextEncoder().encode(
        '<!-- private comment --><svg xmlns="http://www.w3.org/2000/svg"><metadata>Alice</metadata><rect width="10" height="10"/></svg>',
      );
      const expectedClean = new TextEncoder().encode(
        '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
      );
      for (const name of ["diagram", "diagram.bin"]) {
        const issued = yield* issueAttachmentUploadUrl({
          type: "file",
          name,
          mimeType: "image/svg+xml",
          sizeBytes: bytes.length,
        });
        const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
        const claims = yield* validateAttachmentUploadToken(token);
        if (!claims) throw new Error("Expected valid SVG upload claims.");
        expect(claims.name).toBe("file-01.svg");
        expect(issued.attachmentId).toMatch(/-svg$/);
        expect(yield* storeAttachmentUpload(claims, bytes)).toEqual({ ok: true });
        expect(
          NodeFS.readFileSync(NodePath.join(config.attachmentsDir, `${issued.attachmentId}.svg`)),
        ).toEqual(Buffer.from(expectedClean));
        const claimed = yield* claimPendingAttachments({
          threadId: "svg-upload-thread",
          attachments: [
            {
              type: "file",
              id: ChatAttachmentId.make(issued.attachmentId),
              name,
              mimeType: "image/svg+xml",
              sizeBytes: bytes.length,
            },
          ],
        });
        expect(claimed.attachments[0]?.name).toBe("file-01.svg");
        expect(claimed.attachments[0]?.sizeBytes).toBe(expectedClean.byteLength);
        expect(NodeFS.readFileSync(claimed.claimedPaths[0]!)).toEqual(Buffer.from(expectedClean));
        yield* releaseClaimedAttachments(claimed.claimedPaths);
        yield* deletePendingAttachment(issued.attachmentId);
      }
      expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("removes partial streamed uploads that exceed their signed size", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const claims = yield* validateAttachmentUploadToken(token);
      if (!claims) {
        throw new Error("Expected valid upload claims.");
      }

      expect(yield* storeAttachmentUpload(claims, Stream.make(new Uint8Array(7)))).toMatchObject({
        ok: false,
        status: 400,
      });
      expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["file", "image"] as const)("cleans up interrupted %s uploads", (type) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const bytes = new Uint8Array(16);
      const issued = yield* issueAttachmentUploadUrl(
        type === "file"
          ? { type, mimeType: "application/octet-stream", name: "payload.bin", sizeBytes: 20 }
          : { ...uploadInput, sizeBytes: 20 },
      );
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const claims = yield* validateAttachmentUploadToken(token);
      if (!claims) {
        throw new Error("Expected valid upload claims.");
      }

      const nextChunkRequested = yield* Deferred.make<void>();
      const body = Stream.make(bytes).pipe(
        Stream.concat(
          Stream.fromEffect(
            Deferred.succeed(nextChunkRequested, undefined).pipe(Effect.andThen(Effect.never)),
          ),
        ),
      );
      const upload = yield* storeAttachmentUpload(claims, body).pipe(Effect.forkScoped);

      yield* Deferred.await(nextChunkRequested);
      expect(
        NodeFS.readdirSync(config.attachmentsDir).filter((entry) => entry.endsWith(".part")),
      ).toHaveLength(type === "file" ? 1 : 0);

      yield* Fiber.interrupt(upload);
      expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("deletes pending uploads without deleting thread-owned copies", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const uuid = "00000000-0000-4000-8000-0000000000dd";
      const pendingPath = NodePath.join(config.attachmentsDir, `pending-${uuid}.png`);
      const claimedPath = NodePath.join(config.attachmentsDir, `thread-1-${uuid}.png`);
      NodeFS.writeFileSync(pendingPath, Buffer.from("pixels"));
      NodeFS.writeFileSync(claimedPath, Buffer.from("pixels"));

      yield* deletePendingAttachment(`pending-${uuid}`);
      yield* deletePendingAttachment(`pending-${uuid}`);
      yield* deletePendingAttachment(`thread-1-${uuid}`);

      expect(NodeFS.existsSync(pendingPath)).toBe(false);
      expect(NodeFS.existsSync(claimedPath)).toBe(true);
    }).pipe(Effect.provide(layerTest)),
  );
});
