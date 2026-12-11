import {
  MAX_ROAMING_BUNDLE_JSON_BYTES,
  PEER_LINK_PROFILE_BUNDLE_ROUTE,
  PeerLinkProfileBundlePushBody,
  PeerLinkProfileBundlePushResponse,
  PeerLinkProfileBundleStatusResponse,
  ProviderInteractionMode,
  RuntimeMode,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ProfileRoamingService from "../environment/ProfileRoamingService.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import {
  exceededDispatchModeLimit,
  narrowToCeiling,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerLinks from "./PeerLinks.ts";

const NO_STORE = { "cache-control": "no-store" };
const LINK_EXPIRY_HEADER = "x-t3-link-expires-at";
// Allow small envelope overhead (profile, revision, expectedTargetRevision, sourceEnvironmentId) above the bundle cap.
const MAX_HTTP_BODY_BYTES = MAX_ROAMING_BUNDLE_JSON_BYTES + 16 * 1024;

const decodePushBody = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(PeerLinkProfileBundlePushBody)),
);
const encodeStatusResponse = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(PeerLinkProfileBundleStatusResponse)),
);
const encodePushResponse = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(PeerLinkProfileBundlePushResponse)),
);
const decodeModeLimit = Schema.decodeUnknownOption(
  Schema.Struct({ runtimeMode: RuntimeMode, interactionMode: ProviderInteractionMode }),
);

const parseModeLimitHeader = (value: string) => {
  const [runtimeMode, interactionMode, ...rest] = value.trim().split("/");
  return rest.length === 0 ? decodeModeLimit({ runtimeMode, interactionMode }) : Option.none();
};

const refusal = (
  status: number,
  error: string,
  message: string,
  extra?: Readonly<Record<string, unknown>>,
) =>
  HttpServerResponse.jsonUnsafe(
    extra === undefined ? { error, message } : { error, message, ...extra },
    { status, headers: NO_STORE },
  );

const withLinkExpiry = (
  response: HttpServerResponse.HttpServerResponse,
  expiresAt: DateTime.Utc | undefined,
) =>
  expiresAt === undefined
    ? response
    : HttpServerResponse.setHeader(response, LINK_EXPIRY_HEADER, DateTime.formatIso(expiresAt));

const readBoundedBodyText = (
  request: HttpServerRequest.HttpServerRequest,
  maxBytes: number,
): Effect.Effect<string, "too_large" | "read_failed"> => {
  const declaredLength = request.headers["content-length"];
  if (declaredLength !== undefined) {
    const parsedLength = Number.parseInt(declaredLength, 10);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      return Effect.fail("too_large");
    }
  }
  const chunks: Array<Uint8Array> = [];
  let totalBytes = 0;
  return request.stream.pipe(
    Stream.mapError(() => "read_failed" as const),
    Stream.runForEach((chunk) => {
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        return Effect.fail("too_large" as const);
      }
      chunks.push(chunk);
      return Effect.void;
    }),
    Effect.map(() => {
      const merged = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return new TextDecoder("utf-8", { fatal: true }).decode(merged);
    }),
    Effect.catchDefect(() => Effect.fail("read_failed" as const)),
  );
};

const admitRoamingPeerLink = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  // A browser page never holds a link's token, so reject browser-origin requests outright.
  if (request.headers.origin !== undefined) {
    return refusal(
      403,
      "browser_origin_not_allowed",
      "This route does not accept browser requests.",
    );
  }

  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const clientResult = yield* auth.authenticateMcpClient(request).pipe(Effect.result);
  if (clientResult._tag === "Failure") {
    return EnvironmentAuth.isServerAuthCredentialError(clientResult.failure)
      ? refusal(401, "unauthorized", "Only a linked environment's session is accepted here.")
      : refusal(500, "auth_check_failed", "The session could not be checked.");
  }
  const client = clientResult.success;

  if (!client.peerLink) {
    return refusal(403, "not_a_peer_link", "Only a linked environment may push roaming bundles.");
  }

  const settings = yield* ServerSettings.ServerSettingsService;
  const linkedEnabled = yield* settings.getSettings.pipe(
    Effect.map((current) => current.linkedEnvironmentsEnabled),
    Effect.orElseSucceed(() => false),
  );
  if (!linkedEnabled) {
    return refusal(
      403,
      "linked_environments_off",
      "Linked environments is off on the target machine.",
    );
  }

  if (client.access !== "full-access") {
    return refusal(
      403,
      "insufficient_access",
      "Pushing a roaming bundle requires a full-access peer link.",
    );
  }

  const modeLimitHeader = request.headers[McpInvocationContext.MODE_LIMIT_HEADER];
  const narrowedTo =
    modeLimitHeader === undefined ? Option.none() : parseModeLimitHeader(modeLimitHeader);
  if (modeLimitHeader !== undefined && Option.isNone(narrowedTo)) {
    return refusal(400, "invalid_request", "Malformed T3-Mode-Limit header.");
  }
  const rawLimits = McpInvocationContext.clientModeCeiling({
    sessionId: client.sessionId,
    label: client.label,
    access: client.access,
    linked: true,
    ...(Option.isSome(narrowedTo) ? { narrowedTo: narrowedTo.value } : {}),
  });
  const maxRuntimeMode = settings.managedPolicy?.limits?.maxRuntimeMode;
  const managedCeiling =
    settings.managedPolicy === undefined || maxRuntimeMode === undefined
      ? undefined
      : { organization: settings.managedPolicy.organization, maxRuntimeMode };
  const limits = narrowToCeiling(rawLimits, managedCeiling) ?? rawLimits;
  if (
    exceededDispatchModeLimit(limits, {
      runtimeMode: "full-access",
      interactionMode: "default",
    }) !== undefined
  ) {
    return refusal(
      403,
      "mode_limit_exceeded",
      "Request or managed policy limits this environment below full-access roaming pushes.",
    );
  }

  return { request, client };
});

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const roaming = yield* ProfileRoamingService.ProfileRoamingService;
    return Layer.mergeAll(
      HttpRouter.add(
        "GET",
        PEER_LINK_PROFILE_BUNDLE_ROUTE,
        Effect.gen(function* () {
          const admitted = yield* admitRoamingPeerLink;
          if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;

          const current = yield* roaming.get().pipe(Effect.result);
          if (current._tag === "Failure") {
            return refusal(500, "profile_roaming_failed", current.failure.message);
          }
          const payload = yield* encodeStatusResponse({
            profile: current.success.bundle.profile,
            revision: current.success.bundle.revision,
            sourceEnvironmentId: current.success.bundle.source?.environmentId ?? null,
          }).pipe(Effect.option);
          if (payload._tag === "None") {
            return refusal(
              500,
              "profile_roaming_failed",
              "Could not encode roaming bundle status response.",
            );
          }
          return withLinkExpiry(
            HttpServerResponse.text(payload.value, {
              contentType: "application/json",
              headers: NO_STORE,
            }),
            admitted.client.linkExpiresAt,
          );
        }),
      ),
      HttpRouter.add(
        "POST",
        PEER_LINK_PROFILE_BUNDLE_ROUTE,
        Effect.gen(function* () {
          const admitted = yield* admitRoamingPeerLink;
          if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
          const { request } = admitted;

          const rawBody = yield* readBoundedBodyText(request, MAX_HTTP_BODY_BYTES).pipe(
            Effect.result,
          );
          if (rawBody._tag === "Failure") {
            return rawBody.failure === "too_large"
              ? refusal(413, "payload_too_large", "Roaming bundle exceeds maximum allowed size.")
              : refusal(400, "invalid_request", "Could not read roaming bundle request body.");
          }

          const body = yield* decodePushBody(rawBody.success).pipe(Effect.option);
          if (body._tag === "None") {
            return refusal(
              400,
              "invalid_request",
              "Roaming bundle failed validation (check skill slugs, HTTPS/loopback MCP URLs, and size limits).",
            );
          }

          // Re-verify peer admission after reading the body so revocations or settings changes
          // made during upload cannot slip through to commit.
          const reAdmitted = yield* admitRoamingPeerLink;
          if (HttpServerResponse.isHttpServerResponse(reAdmitted)) return reAdmitted;

          const normalizedLabel = reAdmitted.client.label
            .replace(PeerLinks.LINK_CLIENT_NAME_PREFIX, "")
            .trim();
          const applied = yield* roaming
            .applyReceivedBundle({
              profile: body.value.profile,
              revision: body.value.revision,
              expectedTargetRevision: body.value.expectedTargetRevision,
              ...(body.value.allowOverwrite === true ? { allowOverwrite: true } : {}),
              source: {
                environmentId: body.value.sourceEnvironmentId,
                label: normalizedLabel.length > 0 ? normalizedLabel : "Linked Hub",
              },
              skills: body.value.skills,
              mcpTemplates: body.value.mcpTemplates,
            })
            .pipe(Effect.result);

          if (applied._tag === "Failure") {
            if (applied.failure._tag === "ProfileRoamingProfileMismatchError") {
              return refusal(409, "profile_mismatch", applied.failure.message);
            }
            if (applied.failure._tag === "ProfileRoamingStalePushError") {
              return refusal(409, "stale_revision", applied.failure.message);
            }
            if (applied.failure._tag === "ProfileRoamingLocalChangesError") {
              return refusal(409, "target_has_local_edits", applied.failure.message, {
                targetRevision: applied.failure.targetRevision,
              });
            }
            return refusal(500, "profile_roaming_failed", applied.failure.message);
          }

          const payload = yield* encodePushResponse(applied.success).pipe(Effect.option);
          if (payload._tag === "None") {
            return refusal(
              500,
              "profile_roaming_failed",
              "Could not encode roaming bundle response.",
            );
          }

          return withLinkExpiry(
            HttpServerResponse.text(payload.value, {
              contentType: "application/json",
              headers: NO_STORE,
            }),
            reAdmitted.client.linkExpiresAt,
          );
        }),
      ),
    );
  }),
);
