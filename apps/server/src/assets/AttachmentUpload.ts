// @effect-diagnostics nodeBuiltinImport:off -- exclusive copy and streaming hashes are filesystem boundaries missing from Effect's API.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import {
  ATTACHMENT_UPLOAD_URL_TTL_MS,
  type AttachmentCreateUploadUrlInput,
  AttachmentUploadSigningKeyError,
  ChatAttachmentId,
  PersistChatAttachmentsError,
  type PersistChatAttachmentsInput,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

import {
  attachmentFileExtension,
  attachmentRelativePath,
  chatAttachmentStableKey,
  createDeterministicAttachmentId,
  createPendingAttachmentId,
  parseThreadSegmentFromAttachmentId,
  pendingAttachmentSizePath,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentPathById,
  sweepStalePendingAttachments,
} from "../attachmentStore.ts";
import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { base64UrlDecodeUtf8, base64UrlEncode } from "../auth/utils.ts";
import * as AssetSigner from "./AssetSigner.ts";
import * as ServerConfig from "../config.ts";
import { inferImageExtension, parseBase64DataUrl } from "../imageMime.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import {
  IMAGE_METADATA_SIGNATURE_BYTES,
  mayHaveImageMetadata,
  stripImageMetadata,
} from "./imageMetadata.ts";
import { neutralizeAttachmentFilename } from "./attachmentPrivacy.ts";
import { mayHaveDocumentMetadata, stripDocumentMetadata } from "./documentMetadata.ts";
import { mayHaveMediaMetadata, stripMediaMetadata } from "./mediaMetadata.ts";

export const ATTACHMENT_UPLOAD_ROUTE_PREFIX = "/api/attachments/upload";

const PENDING_ATTACHMENT_SWEEP_INTERVAL_MS = 15 * 60_000;
const lastPendingSweepByDirectory = new Map<string, number>();
const pendingUploadLock = Semaphore.makeUnsafe(1);

const AttachmentUploadClaims = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("attachment-upload"),
  type: Schema.Literals(["image", "file"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("image" as const)),
  ),
  attachmentId: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  expiresAt: Schema.Number,
});
export type AttachmentUploadClaims = typeof AttachmentUploadClaims.Type;

const attachmentUploadClaimsJson = Schema.fromJsonString(AttachmentUploadClaims);
const decodeAttachmentUploadClaims = Schema.decodeUnknownOption(attachmentUploadClaimsJson);
const encodeAttachmentUploadClaims = Schema.encodeSync(attachmentUploadClaimsJson);

function decodeClaims(encodedPayload: string): AttachmentUploadClaims | null {
  try {
    return Option.getOrNull(decodeAttachmentUploadClaims(base64UrlDecodeUtf8(encodedPayload)));
  } catch {
    return null;
  }
}

export const issueAttachmentUploadUrl = Effect.fn("AttachmentUpload.issueUrl")(function* (
  input: AttachmentCreateUploadUrlInput,
) {
  const config = yield* ServerConfig.ServerConfig;
  const nowMs = yield* Clock.currentTimeMillis;
  const previousSweep = lastPendingSweepByDirectory.get(config.attachmentsDir);
  if (
    previousSweep === undefined ||
    nowMs - previousSweep >= PENDING_ATTACHMENT_SWEEP_INTERVAL_MS
  ) {
    lastPendingSweepByDirectory.set(config.attachmentsDir, nowMs);
    const swept = sweepStalePendingAttachments({
      attachmentsDir: config.attachmentsDir,
      nowMs,
    });
    if (swept.deleted > 0) {
      yield* Effect.logInfo("Removed expired attachment uploads.", { deleted: swept.deleted });
    }
  }

  const attachmentType = input.type ?? "image";
  const name = neutralizeAttachmentFilename({
    type: attachmentType,
    mimeType: input.mimeType,
    fileName: input.name,
  });
  const attachmentId = createPendingAttachmentId(
    attachmentType === "file" ? attachmentFileExtension(name) : undefined,
  );
  const expiresAt = nowMs + ATTACHMENT_UPLOAD_URL_TTL_MS;
  const encodedPayload = base64UrlEncode(
    encodeAttachmentUploadClaims({
      version: 1,
      kind: "attachment-upload",
      type: attachmentType,
      attachmentId,
      name,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      expiresAt,
    }),
  );

  const signer = yield* AssetSigner.AssetSigner;
  const signature = yield* signer
    .sign(encodedPayload)
    .pipe(Effect.mapError((cause) => new AttachmentUploadSigningKeyError({ cause })));
  return {
    attachmentId,
    relativeUrl: `${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/${encodedPayload}.${signature}`,
    expiresAt,
  };
});

export const validateAttachmentUploadToken = Effect.fn("AttachmentUpload.validateToken")(function* (
  token: string,
) {
  const [encodedPayload, signature, unexpectedSegment] = token.split(".");
  if (!encodedPayload || !signature || unexpectedSegment) {
    return null;
  }

  const signer = yield* AssetSigner.AssetSigner;
  const verified = yield* signer.verify(encodedPayload, signature).pipe(
    Effect.tapError((cause) =>
      Effect.logError("Failed to load the attachment upload signing key.", { cause }),
    ),
    Effect.orElseSucceed(() => false),
  );
  if (!verified) {
    return null;
  }

  const claims = decodeClaims(encodedPayload);
  if (!claims || claims.expiresAt <= (yield* Clock.currentTimeMillis)) {
    return null;
  }
  return claims;
});

export type StoreAttachmentUploadResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: number; readonly detail: string };

export const storeAttachmentUpload = Effect.fn("AttachmentUpload.store")(function* (
  claims: AttachmentUploadClaims,
  body: Uint8Array | HttpServerRequest.HttpServerRequest["stream"],
) {
  if (body instanceof Uint8Array && body.byteLength !== claims.sizeBytes) {
    return {
      ok: false,
      status: 400,
      detail: `Body was ${body.byteLength} bytes, expected ${claims.sizeBytes}.`,
    } satisfies StoreAttachmentUploadResult;
  }

  const config = yield* ServerConfig.ServerConfig;
  const extension =
    claims.type === "file"
      ? attachmentFileExtension(claims.name)
      : inferImageExtension({ mimeType: claims.mimeType, fileName: claims.name });
  const relativePath = `${claims.attachmentId}${extension}`;
  const finalPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath,
  });
  const random = yield* SecureRandom.SecureRandom;
  const partId = yield* random.uuidV4();
  const partPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath: `${relativePath}.${partId}.part`,
  });
  if (!finalPath || !partPath) {
    return { ok: false, status: 500, detail: "Failed to resolve attachment path." };
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sizePartPath = `${partPath}.size.part`;
  let receivedBytes = 0;
  const bodyStream = body instanceof Uint8Array ? Stream.make(body) : body;
  const bounded = bodyStream.pipe(
    Stream.filter((chunk) => chunk.byteLength > 0),
    Stream.takeWhile((chunk) => {
      receivedBytes += chunk.byteLength;
      return receivedBytes <= claims.sizeBytes;
    }),
  );
  return yield* Effect.gen(function* () {
    yield* fileSystem.makeDirectory(path.dirname(finalPath), { recursive: true, mode: 0o700 });
    const [prefix, rest] = yield* Stream.peel(
      bounded,
      Sink.fold(
        () => ({ chunks: new Array<Uint8Array>(), size: 0 }),
        ({ size }) => size < IMAGE_METADATA_SIGNATURE_BYTES,
        (state, chunk: Uint8Array) =>
          Effect.sync(() => {
            state.chunks.push(chunk);
            state.size += chunk.byteLength;
            return state;
          }),
      ),
    );
    const body = Stream.concat(Stream.fromArray(prefix.chunks), rest);
    const header = Buffer.alloc(IMAGE_METADATA_SIGNATURE_BYTES);
    let copied = 0;
    for (const chunk of prefix.chunks) {
      const count = Math.min(header.length - copied, chunk.byteLength);
      header.set(chunk.subarray(0, count), copied);
      copied += count;
    }
    const image =
      claims.type === "image" || mayHaveImageMetadata(header, claims.mimeType, extension);
    const document = !image && mayHaveDocumentMetadata(header, claims.mimeType, extension);
    const media = !image && !document && mayHaveMediaMetadata(header, claims.mimeType, extension);
    const bufferedBytes = image || document || media ? new Uint8Array(claims.sizeBytes) : undefined;
    if (bufferedBytes) {
      let offset = 0;
      yield* Stream.runForEach(body, (chunk) =>
        Effect.sync(() => {
          bufferedBytes.set(chunk, offset);
          offset += chunk.byteLength;
        }),
      );
    } else {
      yield* Stream.run(body, fileSystem.sink(partPath, { mode: 0o600 }));
    }
    if (receivedBytes !== claims.sizeBytes) {
      return {
        ok: false,
        status: 400,
        detail: `Body was ${receivedBytes} bytes, expected ${claims.sizeBytes}.`,
      } satisfies StoreAttachmentUploadResult;
    }
    let storedBytes = receivedBytes;
    if (bufferedBytes) {
      const stripped = image
        ? yield* stripImageMetadata(bufferedBytes)
        : document
          ? yield* stripDocumentMetadata(bufferedBytes, {
              mimeType: claims.mimeType,
              extension,
            })
          : yield* stripMediaMetadata(bufferedBytes, {
              mimeType: claims.mimeType,
              extension,
            });
      storedBytes = stripped.byteLength;
      yield* fileSystem.writeFile(partPath, stripped, { mode: 0o600 });
      if (storedBytes !== receivedBytes) {
        yield* fileSystem.writeFileString(sizePartPath, String(receivedBytes), { mode: 0o600 });
      }
    }
    const published = yield* Effect.gen(function* () {
      // Publish the signed length first so claims can validate it as soon as the file is visible.
      if (storedBytes !== receivedBytes) {
        yield* fileSystem.rename(sizePartPath, pendingAttachmentSizePath(finalPath));
      }
      // Publishing without replacement keeps an upload and its cached text immutable.
      return yield* fileSystem.link(partPath, finalPath).pipe(
        Effect.as(true),
        Effect.catch((error) => {
          if (error.reason._tag === "AlreadyExists") return Effect.succeed(false);
          return Effect.tryPromise({
            try: () => NodeFSP.copyFile(partPath, finalPath, NodeFSP.constants.COPYFILE_EXCL),
            catch: (cause) =>
              PlatformError.systemError({
                _tag:
                  cause instanceof Error && "code" in cause && cause.code === "EEXIST"
                    ? "AlreadyExists"
                    : "Unknown",
                module: "FileSystem",
                method: "copyFile",
                pathOrDescriptor: finalPath,
                cause,
              }),
          }).pipe(
            Effect.as(true),
            Effect.catchIf(
              (error) => error.reason._tag === "AlreadyExists",
              () => Effect.succeed(false),
            ),
          );
        }),
      );
    }).pipe(Effect.uninterruptible, pendingUploadLock.withPermits(1));
    if (!published) {
      if (Number((yield* fileSystem.stat(finalPath)).size) !== storedBytes) {
        return { ok: false, status: 409, detail: "Attachment already uploaded." };
      }
      const hashes = yield* Effect.forEach([partPath, finalPath], (file) =>
        fileSystem.stream(file).pipe(
          Stream.runFold(
            () => NodeCrypto.createHash("sha256"),
            (hash, chunk) => hash.update(chunk),
          ),
          Effect.map((hash) => hash.digest("hex")),
        ),
      );
      if (hashes[0] !== hashes[1]) {
        return { ok: false, status: 409, detail: "Attachment already uploaded." };
      }
    }
    const documents = yield* DocumentText.DocumentText;
    yield* documents.ensure(finalPath);
    return { ok: true } satisfies StoreAttachmentUploadResult;
  }).pipe(
    Effect.scoped,
    Effect.catchTags({
      ImageMetadataStripError: (error) =>
        Effect.succeed({
          ok: false,
          status: 422,
          detail: error.message,
        } satisfies StoreAttachmentUploadResult),
      DocumentMetadataStripError: (error) =>
        Effect.succeed({
          ok: false,
          status: 422,
          detail: error.message,
        } satisfies StoreAttachmentUploadResult),
      MediaMetadataStripError: (error) =>
        Effect.succeed({
          ok: false,
          status: 422,
          detail: error.message,
        } satisfies StoreAttachmentUploadResult),
    }),
    Effect.catch((cause) =>
      Effect.logError("Failed to persist attachment upload.", {
        attachmentId: claims.attachmentId,
        cause,
      }).pipe(
        Effect.as({
          ok: false,
          status: 500,
          detail: "Failed to persist upload.",
        } satisfies StoreAttachmentUploadResult),
      ),
    ),
    Effect.ensuring(
      Effect.forEach(
        [partPath, sizePartPath],
        (file) => fileSystem.remove(file, { force: true }).pipe(Effect.ignore),
        { discard: true },
      ),
    ),
  );
});

export const persistChatAttachments = Effect.fn("AttachmentUpload.persistChatAttachments")(
  function* (input: PersistChatAttachmentsInput) {
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* Effect.forEach(
      input.attachments.map((attachment, index) => ({ attachment, index })),
      Effect.fn("AttachmentUpload.persistChatAttachment")(function* ({ attachment, index }) {
        const neutralName = neutralizeAttachmentFilename({
          type: "image",
          mimeType: attachment.mimeType,
          fileName: attachment.name,
          index: index + 1,
        });
        const parsed = parseBase64DataUrl(attachment.dataUrl);
        if (parsed === null || parsed.mimeType !== attachment.mimeType.toLowerCase()) {
          return yield* new PersistChatAttachmentsError({
            message: `Attachment ${neutralName} has an invalid image payload.`,
          });
        }
        const bytes = yield* Effect.fromResult(Base64.decode(parsed.base64)).pipe(
          Effect.mapError(
            (cause) =>
              new PersistChatAttachmentsError({
                message: `Attachment ${neutralName} is not valid base64.`,
                cause,
              }),
          ),
        );
        if (bytes.byteLength !== attachment.sizeBytes) {
          return yield* new PersistChatAttachmentsError({
            message: `Attachment ${neutralName} size does not match its payload.`,
          });
        }
        const stripped = yield* stripImageMetadata(bytes).pipe(
          Effect.mapError(
            (cause) =>
              new PersistChatAttachmentsError({
                message: `Attachment ${neutralName} could not be sanitized.`,
                cause,
              }),
          ),
        );
        const rawId = createDeterministicAttachmentId(
          input.threadId,
          chatAttachmentStableKey(input.messageId, index, stripped),
        );
        if (rawId === null) {
          return yield* new PersistChatAttachmentsError({
            message: "Could not allocate an attachment identifier.",
          });
        }
        const persisted = {
          type: "image" as const,
          id: ChatAttachmentId.make(rawId),
          name: neutralName,
          mimeType: attachment.mimeType,
          sizeBytes: stripped.byteLength,
        };
        yield* fileSystem
          .writeFile(
            path.join(config.attachmentsDir, attachmentRelativePath(persisted)!),
            stripped,
            {
              mode: 0o600,
            },
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new PersistChatAttachmentsError({
                  message: `Could not persist attachment ${neutralName}.`,
                  cause,
                }),
            ),
          );
        return persisted;
      }),
      { concurrency: 2 },
    );
  },
);

export const deletePendingAttachment = Effect.fn("AttachmentUpload.deletePending")(
  function* (attachmentId: string) {
    if (parseThreadSegmentFromAttachmentId(attachmentId) !== PENDING_ATTACHMENT_THREAD_SEGMENT) {
      return;
    }

    const config = yield* ServerConfig.ServerConfig;
    const attachmentPath = resolveAttachmentPathById({
      attachmentsDir: config.attachmentsDir,
      attachmentId,
    });
    if (!attachmentPath) {
      return;
    }

    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.remove(attachmentPath, { force: true }).pipe(Effect.orElseSucceed(() => {}));
    yield* fileSystem.remove(`${attachmentPath}.txt`, { force: true }).pipe(Effect.ignore);
    yield* fileSystem
      .remove(pendingAttachmentSizePath(attachmentPath), { force: true })
      .pipe(Effect.ignore);
  },
  Effect.uninterruptible,
  pendingUploadLock.withPermits(1),
);
