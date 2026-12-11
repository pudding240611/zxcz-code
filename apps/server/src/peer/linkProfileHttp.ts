import {
  PEER_LINK_PROFILE_BUNDLE_ROUTE,
  PeerLinkProfileBundlePushBody,
  PeerLinkProfileBundlePushResponse,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ProfileRoamingService from "../environment/ProfileRoamingService.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";

const NO_STORE = { "cache-control": "no-store" };
const LINK_EXPIRY_HEADER = "x-t3-link-expires-at";
const MAX_PROFILE_BUNDLE_BODY_BYTES = 3 * 1024 * 1024;

const decodePushBody = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(PeerLinkProfileBundlePushBody)),
);
const encodePushResponse = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(PeerLinkProfileBundlePushResponse)),
);

const refusal = (status: number, error: string, message: string) =>
  HttpServerResponse.jsonUnsafe({ error, message }, { status, headers: NO_STORE });

const withLinkExpiry = (
  response: HttpServerResponse.HttpServerResponse,
  expiresAt: DateTime.Utc | undefined,
) =>
  expiresAt === undefined
    ? response
    : HttpServerResponse.setHeader(response, LINK_EXPIRY_HEADER, DateTime.formatIso(expiresAt));

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const roaming = yield* ProfileRoamingService.ProfileRoamingService;
    return HttpRouter.add(
      "POST",
      PEER_LINK_PROFILE_BUNDLE_ROUTE,
      Effect.gen(function* () {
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
          return refusal(
            403,
            "not_a_peer_link",
            "Only a linked environment may push roaming bundles.",
          );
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

        const maxRuntimeMode = settings.managedPolicy?.limits?.maxRuntimeMode;
        if (maxRuntimeMode !== undefined && maxRuntimeMode !== "full-access") {
          return refusal(
            403,
            "mode_limit_exceeded",
            "Managed policy limits this environment below full-access roaming pushes.",
          );
        }

        const rawBody = yield* request.text.pipe(Effect.option);
        if (rawBody._tag === "None") {
          return refusal(400, "invalid_request", "Could not read roaming bundle request body.");
        }
        if (new TextEncoder().encode(rawBody.value).byteLength > MAX_PROFILE_BUNDLE_BODY_BYTES) {
          return refusal(413, "payload_too_large", "Roaming bundle exceeds maximum allowed size.");
        }

        const body = yield* decodePushBody(rawBody.value).pipe(Effect.option);
        if (body._tag === "None") {
          return refusal(
            400,
            "invalid_request",
            "Roaming bundle failed validation (check skill slugs, non-secret HTTPS/loopback MCP URLs, and limits).",
          );
        }

        const normalizedLabel = client.label.replace(PeerLinks.LINK_CLIENT_NAME_PREFIX, "").trim();
        const applied = yield* roaming
          .applyReceivedBundle({
            profile: body.value.profile,
            revision: body.value.revision,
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
          client.linkExpiresAt,
        );
      }),
    );
  }),
);
