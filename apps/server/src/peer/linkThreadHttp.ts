import {
  CommandId,
  linkOriginIsFenced,
  MessageId,
  OrchestrationV2GetTurnItemResult,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadStreamItem,
  PEER_LINK_THREAD_CONTROL_ROUTE,
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_INTERRUPT_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
  PEER_LINK_THREAD_RESPOND_ROUTE,
  PEER_LINK_THREAD_SEND_ROUTE,
  PEER_LINK_THREAD_STREAM_ROUTE,
  PeerLinkThreadControlAvailability,
  PeerLinkThreadInterruptBody,
  PeerLinkThreadInterruptResult,
  PeerLinkThreadRespondBody,
  PeerLinkThreadRespondResult,
  PeerLinkThreadSendBody,
  PeerLinkThreadSendResult,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { PrivateThreadAudience } from "../memory/PrivateMemoryThreads.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { eventStreamResponse } from "../eventStreamResponse.ts";
import { API_MAX_BODY_BYTES } from "../http.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { isActiveRun, isProviderSignOutPrompt } from "../orchestration-v2/CommandPolicy.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
  exceededDispatchModeLimit,
  narrowToCeiling,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { subscribeOrchestrationV2Thread } from "../ws.ts";

/** How soon an open stream ends after its link is revoked here or the beta is turned off. */
const ACCESS_RECHECK_INTERVAL = Duration.seconds(30);
const NO_STORE = { "cache-control": "no-store" };

// The owner's thread types hold DateTime values; the JSON codec writes them as strings.
const encodeStreamItem = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem)),
);
const encodeHistoryPage = Schema.encodeEffect(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage));
const encodeItem = Schema.encodeEffect(Schema.toCodecJson(OrchestrationV2GetTurnItemResult));
const decodeSendBody = Schema.decodeUnknownEffect(PeerLinkThreadSendBody);
const decodeInterruptBody = Schema.decodeUnknownEffect(PeerLinkThreadInterruptBody);
const decodeRespondBody = Schema.decodeUnknownEffect(PeerLinkThreadRespondBody);
const encodeSendResult = Schema.encodeEffect(Schema.toCodecJson(PeerLinkThreadSendResult));
const encodeInterruptResult = Schema.encodeEffect(
  Schema.toCodecJson(PeerLinkThreadInterruptResult),
);
const encodeRespondResult = Schema.encodeEffect(Schema.toCodecJson(PeerLinkThreadRespondResult));
const encodeControlAvailability = Schema.encodeEffect(
  Schema.toCodecJson(PeerLinkThreadControlAvailability),
);
const decodeModeLimit = Schema.decodeUnknownOption(
  Schema.Struct({ runtimeMode: RuntimeMode, interactionMode: ProviderInteractionMode }),
);

const parseModeLimitHeader = (value: string) => {
  const [runtimeMode, interactionMode, ...rest] = value.trim().split("/");
  return rest.length === 0 ? decodeModeLimit({ runtimeMode, interactionMode }) : Option.none();
};

const refusal = (status: number, error: string, message?: string) =>
  HttpServerResponse.jsonUnsafe(message === undefined ? { error } : { error, message }, {
    status,
    headers: NO_STORE,
  });

const errorMessage = (error: unknown): string =>
  error instanceof Error
    ? error.message
    : typeof error === "object" &&
        error !== null &&
        "message" in error &&
        typeof (error as { readonly message?: unknown }).message === "string"
      ? (error as { readonly message: string }).message
      : String(error);

/** Authenticates a peer link session without requiring a query string thread ID. */
const admitLinkSession = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined) return refusal(403, "origin_not_allowed");
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const settings = yield* ServerSettings.ServerSettingsService;
  const linksEnabled = settings.getSettings.pipe(
    Effect.map((current) => current.linkedEnvironmentsEnabled),
    Effect.orElseSucceed(() => false),
  );
  // Verifying renews the link's session, as each `/mcp` call does.
  const verify = auth.authenticateMcpClient(request).pipe(Effect.option);
  const client = yield* verify;
  if (client._tag === "None") return refusal(401, "unauthorized");
  if (!client.value.peerLink) return refusal(403, "not_a_link_session");
  if (!(yield* linksEnabled)) return refusal(403, "linked_environments_off");
  return {
    request,
    client: client.value,
    managedPolicy: settings.managedPolicy,
    /** Completes once the link's session or the beta no longer admits it. */
    revoked: Effect.all([verify, linksEnabled]).pipe(
      Effect.repeat({
        schedule: Schedule.spaced(ACCESS_RECHECK_INTERVAL),
        until: ([current, enabled]) => current._tag === "None" || !enabled,
      }),
    ),
  };
});

/**
 * Admits a peer link's session for reads, as `/mcp` does: no browser origin, the link's own
 * bearer, and the Linked environments beta on here. Every access level may read.
 */
const admitLink = Effect.gen(function* () {
  const session = yield* admitLinkSession;
  if (HttpServerResponse.isHttpServerResponse(session)) return session;
  const params = new URLSearchParams(session.request.url.split("?", 2)[1] ?? "");
  const threadId = params.get("thread");
  if (!threadId) return refusal(400, "invalid_request");
  const threads = yield* ThreadManagement.ThreadManagementService;
  const shell = yield* threads
    .getThreadShell(ThreadId.make(threadId))
    .pipe(Effect.provideService(PrivateThreadAudience, false), Effect.option);
  if (shell._tag === "None") return refusal(500, "thread_read_failed");
  if (shell.value === null || shell.value.deletedAt !== null) {
    return refusal(404, "thread_not_found");
  }
  return {
    threadId: shell.value.id,
    params,
    linkExpiresAt: session.client.linkExpiresAt,
    revoked: session.revoked,
  };
});

/**
 * Authenticates a peer link session for control mutations (`send`, `interrupt`, `respond`) before
 * any request body is read: refuses read-only links and computes the effective mode ceiling.
 */
const admitLinkControlSession = Effect.gen(function* () {
  const session = yield* admitLinkSession;
  if (HttpServerResponse.isHttpServerResponse(session)) return session;
  if (session.client.access === "read-only") {
    return refusal(403, "read_only_link");
  }
  const modeLimitHeader = session.request.headers[McpInvocationContext.MODE_LIMIT_HEADER];
  const narrowedTo =
    modeLimitHeader === undefined ? Option.none() : parseModeLimitHeader(modeLimitHeader);
  if (modeLimitHeader !== undefined && Option.isNone(narrowedTo)) {
    return refusal(400, "invalid_request", "Malformed T3-Mode-Limit header.");
  }
  const rawLimits = McpInvocationContext.clientModeCeiling({
    sessionId: session.client.sessionId,
    label: session.client.label,
    access: session.client.access,
    linked: true,
    ...(Option.isSome(narrowedTo) ? { narrowedTo: narrowedTo.value } : {}),
  });
  const maxRuntimeMode = session.managedPolicy?.limits?.maxRuntimeMode;
  const managedCeiling =
    session.managedPolicy === undefined || maxRuntimeMode === undefined
      ? undefined
      : { organization: session.managedPolicy.organization, maxRuntimeMode };
  const limits = narrowToCeiling(rawLimits, managedCeiling) ?? rawLimits;
  return {
    client: session.client,
    limits,
  };
});

/**
 * Revalidates the peer control session after the body has been read and authorizes the target
 * thread: enforces `linkOrigin` fencing below full access and checks the thread's mode ceiling.
 */
const admitLinkControlThread = Effect.fn("linkThreadHttp.admitLinkControlThread")(function* (
  threadId: ThreadId,
) {
  // Re-check session validity and linkedEnvironmentsEnabled after reading the body so a
  // revocation or setting change during upload cannot dispatch a mutation.
  const session = yield* admitLinkControlSession;
  if (HttpServerResponse.isHttpServerResponse(session)) return session;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const shell = yield* threads
    .getThreadShell(threadId)
    .pipe(Effect.provideService(PrivateThreadAudience, false), Effect.option);
  if (shell._tag === "None") return refusal(500, "thread_read_failed");
  if (shell.value === null || shell.value.deletedAt !== null) {
    return refusal(404, "thread_not_found");
  }
  const origin = {
    sessionId: session.client.sessionId,
    label: session.client.label,
    access: session.client.access,
  };
  if (linkOriginIsFenced(origin) && shell.value.linkOrigin?.sessionId !== origin.sessionId) {
    return refusal(403, "link_fenced");
  }
  const exceeded = exceededDispatchModeLimit(session.limits, {
    runtimeMode: shell.value.runtimeMode,
    interactionMode: shell.value.interactionMode,
  });
  if (exceeded !== undefined) {
    return refusal(
      403,
      "mode_limit_exceeded",
      `This thread's ${exceeded} mode exceeds the peer link's mode ceiling (${session.limits.runtimeMode}/${session.limits.interactionMode}).`,
    );
  }
  return {
    shell: shell.value,
    client: session.client,
    limits: session.limits,
    threads,
  };
});

const withLinkExpiry = (
  response: HttpServerResponse.HttpServerResponse,
  linkExpiresAt: DateTime.Utc | undefined,
) =>
  linkExpiresAt === undefined
    ? response
    : HttpServerResponse.setHeader(
        response,
        McpInvocationContext.LINK_EXPIRES_AT_HEADER,
        DateTime.formatIso(linkExpiresAt),
      );

const readJsonBody = Effect.fn("linkThreadHttp.readJsonBody")(function* <A>(
  decode: (value: unknown) => Effect.Effect<A, Schema.SchemaError>,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const contentLength = request.headers["content-length"];
  if (contentLength !== undefined) {
    const parsedLength = Number(contentLength);
    if (!Number.isFinite(parsedLength) || parsedLength > API_MAX_BODY_BYTES) {
      return refusal(413, "body_too_large");
    }
  }
  // Chunked requests carry no content-length, so the reader itself is capped.
  const raw = yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(API_MAX_BODY_BYTES)),
    Effect.result,
  );
  if (raw._tag === "Failure") {
    if (
      raw.failure.reason._tag === "RequestParseError" &&
      raw.failure.reason.reason === "BodyTooLarge"
    ) {
      return refusal(413, "body_too_large");
    }
    return refusal(400, "invalid_request");
  }
  const decoded = yield* decode(raw.success).pipe(Effect.option);
  if (decoded._tag === "None") return refusal(400, "invalid_request");
  return decoded.value;
});

// The owner's thread subscription with a bounded snapshot: the same items, in the same order.
const streamRoute = HttpRouter.add(
  "GET",
  PEER_LINK_THREAD_STREAM_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLink;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const items = yield* subscribeOrchestrationV2Thread({
      threadId: admitted.threadId,
      acceptBoundedSnapshot: true,
    }).pipe(Effect.option);
    if (items._tag === "None") return refusal(500, "thread_read_failed");
    return withLinkExpiry(
      eventStreamResponse(
        items.value.pipe(
          // A failed read closes the response; the linking environment reports it and reconnects.
          Stream.catchCause(() => Stream.empty),
          Stream.interruptWhen(admitted.revoked),
        ),
        encodeStreamItem,
      ),
      admitted.linkExpiresAt,
    );
  }),
);

const historyRoute = HttpRouter.add(
  "GET",
  PEER_LINK_THREAD_HISTORY_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLink;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const cursor = admitted.params.get("cursor");
    if (!cursor) return refusal(400, "invalid_request");
    const threads = yield* ThreadManagement.ThreadManagementService;
    const body = yield* threads
      .getThreadHistoryPage(admitted.threadId, cursor)
      .pipe(Effect.flatMap(encodeHistoryPage), Effect.option);
    if (body._tag === "None") return refusal(500, "thread_read_failed");
    return withLinkExpiry(
      HttpServerResponse.jsonUnsafe(body.value, { headers: NO_STORE }),
      admitted.linkExpiresAt,
    );
  }),
);

const itemRoute = HttpRouter.add(
  "GET",
  PEER_LINK_THREAD_ITEM_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLink;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const itemId = admitted.params.get("item");
    if (!itemId) return refusal(400, "invalid_request");
    const threads = yield* ThreadManagement.ThreadManagementService;
    const body = yield* threads
      .getTurnItem({ threadId: admitted.threadId, itemId: TurnItemId.make(itemId) })
      .pipe(Effect.flatMap(encodeItem), Effect.option);
    if (body._tag === "None") return refusal(500, "thread_read_failed");
    return withLinkExpiry(
      HttpServerResponse.jsonUnsafe(body.value, { headers: NO_STORE }),
      admitted.linkExpiresAt,
    );
  }),
);

const sendRoute = HttpRouter.add(
  "POST",
  PEER_LINK_THREAD_SEND_ROUTE,
  Effect.gen(function* () {
    const session = yield* admitLinkControlSession;
    if (HttpServerResponse.isHttpServerResponse(session)) return session;
    const body = yield* readJsonBody(decodeSendBody);
    if (HttpServerResponse.isHttpServerResponse(body)) return body;
    if (isProviderSignOutPrompt({ text: body.message, attachments: [] })) {
      return refusal(
        403,
        "provider_sign_out_not_allowed",
        "Provider sign-out commands cannot be sent over a peer link.",
      );
    }
    const admitted = yield* admitLinkControlThread(body.threadId);
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const random = yield* SecureRandom.SecureRandom;
    const suffix = body.clientRequestId?.slice(0, 128) ?? (yield* random.uuidV4());
    const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
    const sent = yield* admitted.threads
      .sendToThread({
        projectId: admitted.shell.projectId,
        commandId: CommandId.make(`peer-link:${admitted.client.sessionId}:send:${suffix}`),
        threadId: admitted.shell.id,
        messageId: MessageId.make(`peer-link:${admitted.client.sessionId}:msg:${suffix}`),
        text: body.message,
        attachments: [],
        mode: body.mode ?? "auto",
        ...(body.freshContext === undefined ? {} : { freshContext: body.freshContext }),
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(
        Effect.provideService(DispatchModeLimit, { ...admitted.limits, refused }),
        Effect.result,
      );
    if (sent._tag === "Failure") {
      if ((yield* Ref.get(refused)) !== undefined) {
        return refusal(
          403,
          "mode_limit_exceeded",
          "The thread mode rose above this peer link's ceiling.",
        );
      }
      if (sent.failure._tag === "ThreadManagementThreadNotFoundError") {
        return refusal(404, "thread_not_found");
      }
      if (
        sent.failure._tag === "OrchestratorDispatchError" ||
        sent.failure._tag === "ThreadManagementProviderInstanceDisabledError"
      ) {
        return refusal(400, "invalid_request", errorMessage(sent.failure));
      }
      return refusal(500, "thread_control_failed", errorMessage(sent.failure));
    }
    const payload = yield* encodeSendResult({
      runId: sent.success.run.id,
      messageId: sent.success.message.id,
      delivery: sent.success.delivery,
    }).pipe(Effect.option);
    if (payload._tag === "None") return refusal(500, "thread_control_failed");
    return withLinkExpiry(
      HttpServerResponse.jsonUnsafe(payload.value, { headers: NO_STORE }),
      admitted.client.linkExpiresAt,
    );
  }),
);

const interruptRoute = HttpRouter.add(
  "POST",
  PEER_LINK_THREAD_INTERRUPT_ROUTE,
  Effect.gen(function* () {
    const session = yield* admitLinkControlSession;
    if (HttpServerResponse.isHttpServerResponse(session)) return session;
    const body = yield* readJsonBody(decodeInterruptBody);
    if (HttpServerResponse.isHttpServerResponse(body)) return body;
    const admitted = yield* admitLinkControlThread(body.threadId);
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const random = yield* SecureRandom.SecureRandom;
    const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
    const interrupted = yield* admitted.threads
      .interruptThread({
        projectId: admitted.shell.projectId,
        commandId: CommandId.make(
          `peer-link:${admitted.client.sessionId}:interrupt:${yield* random.uuidV4()}`,
        ),
        threadId: admitted.shell.id,
        ...(body.runId === undefined ? {} : { runId: body.runId }),
      })
      .pipe(
        Effect.provideService(DispatchModeLimit, { ...admitted.limits, refused }),
        Effect.result,
      );
    if (interrupted._tag === "Failure") {
      if ((yield* Ref.get(refused)) !== undefined) {
        return refusal(
          403,
          "mode_limit_exceeded",
          "The thread mode rose above this peer link's ceiling.",
        );
      }
      if (interrupted.failure._tag === "ThreadManagementThreadNotFoundError") {
        return refusal(404, "thread_not_found");
      }
      if (interrupted.failure._tag === "OrchestratorDispatchError") {
        return refusal(400, "invalid_request", errorMessage(interrupted.failure));
      }
      return refusal(500, "thread_control_failed", errorMessage(interrupted.failure));
    }
    const payload = yield* encodeInterruptResult({
      status: interrupted.success.type,
    }).pipe(Effect.option);
    if (payload._tag === "None") return refusal(500, "thread_control_failed");
    return withLinkExpiry(
      HttpServerResponse.jsonUnsafe(payload.value, { headers: NO_STORE }),
      admitted.client.linkExpiresAt,
    );
  }),
);

const respondRoute = HttpRouter.add(
  "POST",
  PEER_LINK_THREAD_RESPOND_ROUTE,
  Effect.gen(function* () {
    const session = yield* admitLinkControlSession;
    if (HttpServerResponse.isHttpServerResponse(session)) return session;
    const body = yield* readJsonBody(decodeRespondBody);
    if (HttpServerResponse.isHttpServerResponse(body)) return body;
    const hasDecision = body.decision !== undefined;
    const hasAnswers = body.answers !== undefined;
    if (hasDecision === hasAnswers || (hasAnswers && body.feedback !== undefined)) {
      return refusal(
        400,
        "invalid_request",
        "Provide either an approval decision or user-input answers.",
      );
    }
    const admitted = yield* admitLinkControlThread(body.threadId);
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    // Links below full access must not self-approve tool prompts or persist approval rules.
    if (hasDecision && admitted.client.access !== "full-access") {
      return refusal(
        403,
        "approval_requires_full_access",
        "Answering permission approvals over a peer link requires a full-access link.",
      );
    }
    const records = yield* admitted.threads
      .getThreadRecords(admitted.shell.id, ["runtimeRequests"])
      .pipe(Effect.option);
    if (records._tag === "None") {
      return refusal(500, "thread_control_failed");
    }
    const pending = records.value.runtimeRequests.find(
      (candidate) => candidate.id === body.requestId && candidate.status === "pending",
    );
    if (pending === undefined) {
      return refusal(400, "invalid_request", `Runtime request ${body.requestId} is not pending.`);
    }
    if (pending.kind === "auth_refresh" || pending.kind === "dynamic_tool_call") {
      return refusal(
        403,
        "request_kind_not_allowed",
        `Runtime request kind "${pending.kind}" cannot be answered over a peer link.`,
      );
    }
    if (pending.kind === "user_input" && !hasAnswers) {
      return refusal(400, "invalid_request", "User-input requests require answers.");
    }
    if (pending.kind !== "user_input" && !hasDecision) {
      return refusal(400, "invalid_request", "Approval requests require a decision.");
    }
    const random = yield* SecureRandom.SecureRandom;
    const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
    const responded = yield* admitted.threads
      .dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make(
          `peer-link:${admitted.client.sessionId}:respond:${body.requestId}:${yield* random.uuidV4()}`,
        ),
        threadId: admitted.shell.id,
        requestId: body.requestId,
        ...(body.decision === undefined ? {} : { decision: body.decision }),
        ...(body.feedback === undefined ? {} : { feedback: body.feedback }),
        ...(body.answers === undefined ? {} : { answers: body.answers }),
      })
      .pipe(
        Effect.provideService(DispatchModeLimit, { ...admitted.limits, refused }),
        Effect.result,
      );
    if (responded._tag === "Failure") {
      if ((yield* Ref.get(refused)) !== undefined) {
        return refusal(
          403,
          "mode_limit_exceeded",
          "The thread mode rose above this peer link's ceiling.",
        );
      }
      if (responded.failure._tag === "OrchestratorDispatchError") {
        return refusal(400, "invalid_request", errorMessage(responded.failure));
      }
      return refusal(500, "thread_control_failed", errorMessage(responded.failure));
    }
    const payload = yield* encodeRespondResult({
      sequence: responded.success.sequence,
    }).pipe(Effect.option);
    if (payload._tag === "None") return refusal(500, "thread_control_failed");
    return withLinkExpiry(
      HttpServerResponse.jsonUnsafe(payload.value, { headers: NO_STORE }),
      admitted.client.linkExpiresAt,
    );
  }),
);

const controlRoute = HttpRouter.add(
  "GET",
  PEER_LINK_THREAD_CONTROL_ROUTE,
  Effect.gen(function* () {
    const session = yield* admitLinkSession;
    if (HttpServerResponse.isHttpServerResponse(session)) return session;
    const params = new URLSearchParams(session.request.url.split("?", 2)[1] ?? "");
    const threadId = params.get("thread");
    if (!threadId) return refusal(400, "invalid_request");
    const modeLimitHeader = session.request.headers[McpInvocationContext.MODE_LIMIT_HEADER];
    const narrowedTo =
      modeLimitHeader === undefined ? Option.none() : parseModeLimitHeader(modeLimitHeader);
    if (modeLimitHeader !== undefined && Option.isNone(narrowedTo)) {
      return refusal(400, "invalid_request", "Malformed T3-Mode-Limit header.");
    }
    const threads = yield* ThreadManagement.ThreadManagementService;
    const shell = yield* threads
      .getThreadShell(ThreadId.make(threadId))
      .pipe(Effect.provideService(PrivateThreadAudience, false), Effect.option);
    if (shell._tag === "None") return refusal(500, "thread_read_failed");
    if (shell.value === null || shell.value.deletedAt !== null) {
      return refusal(404, "thread_not_found");
    }

    let availability: PeerLinkThreadControlAvailability;
    if (session.client.access === "read-only") {
      availability = {
        canSend: false,
        canInterrupt: false,
        canApprove: false,
        canAnswerQuestions: false,
        reason: "read_only",
        label: null,
      };
    } else {
      const origin = {
        sessionId: session.client.sessionId,
        label: session.client.label,
        access: session.client.access,
      };
      const rawLimits = McpInvocationContext.clientModeCeiling({
        sessionId: session.client.sessionId,
        label: session.client.label,
        access: session.client.access,
        linked: true,
        ...(Option.isSome(narrowedTo) ? { narrowedTo: narrowedTo.value } : {}),
      });
      const maxRuntimeMode = session.managedPolicy?.limits?.maxRuntimeMode;
      const managedCeiling =
        session.managedPolicy === undefined || maxRuntimeMode === undefined
          ? undefined
          : { organization: session.managedPolicy.organization, maxRuntimeMode };
      const limits = narrowToCeiling(rawLimits, managedCeiling) ?? rawLimits;
      const activeRunCheck = yield* threads
        .getThreadRecords(shell.value.id, [
          "runs",
          "attempts",
          "providerTurns",
          "providerThreads",
          "providerSessions",
        ])
        .pipe(
          Effect.map(({ runs, attempts, providerTurns, providerThreads, providerSessions }) => {
            const activeRun = runs.findLast(isActiveRun);
            // Automatic sends queue while a run is preparing/starting, waiting after its turn,
            // or has no live running provider turn (see CommandPolicy.resolveDeliveryIntent).
            if (
              activeRun === undefined ||
              activeRun.status !== "running" ||
              activeRun.activeAttemptId === undefined ||
              activeRun.activeAttemptId === null ||
              !providerTurns.some(
                (turn) =>
                  turn.runAttemptId === activeRun.activeAttemptId && turn.status === "running",
              )
            ) {
              return undefined;
            }
            const providerThread = providerThreads.find(
              (candidate) => candidate.id === activeRun.providerThreadId,
            );
            const providerSession =
              providerThread?.providerSessionId == null
                ? undefined
                : providerSessions.find(
                    (candidate) => candidate.id === providerThread.providerSessionId,
                  );
            // Match Orchestrator.turnStartedModes fallback when startedModes is not yet recorded.
            const modes = attempts.find((attempt) => attempt.id === activeRun.activeAttemptId)
              ?.startedModes ?? {
              runtimeMode: "full-access" as const,
              interactionMode: "default" as const,
            };
            return {
              modes,
              steersActiveTurn: providerSession?.capabilities.turns.supportsActiveSteering === true,
            };
          }),
          Effect.orElseSucceed(() => undefined),
        );
      const shellModeExceeded =
        exceededDispatchModeLimit(limits, {
          runtimeMode: shell.value.runtimeMode,
          interactionMode: shell.value.interactionMode,
        }) !== undefined;
      const activeRunModeExceeded =
        activeRunCheck !== undefined &&
        exceededDispatchModeLimit(limits, activeRunCheck.modes) !== undefined;
      const sendBlockedByActiveTurn = activeRunModeExceeded && activeRunCheck.steersActiveTurn;
      if (linkOriginIsFenced(origin) && shell.value.linkOrigin?.sessionId !== origin.sessionId) {
        availability = {
          canSend: false,
          canInterrupt: false,
          canApprove: false,
          canAnswerQuestions: false,
          reason: "fenced",
          label: null,
        };
      } else if (shellModeExceeded || sendBlockedByActiveTurn) {
        availability = {
          canSend: false,
          // Interrupt checks thread shell modes, so Stop stays available when only the active turn exceeds the ceiling.
          canInterrupt: !shellModeExceeded,
          canApprove: false,
          canAnswerQuestions: false,
          reason: "mode_limited",
          label: null,
        };
      } else {
        availability = {
          canSend: true,
          canInterrupt: true,
          canApprove: session.client.access === "full-access" && !activeRunModeExceeded,
          canAnswerQuestions: !activeRunModeExceeded,
          reason: null,
          label: null,
        };
      }
    }
    const payload = yield* encodeControlAvailability(availability).pipe(Effect.option);
    if (payload._tag === "None") return refusal(500, "thread_read_failed");
    return withLinkExpiry(
      HttpServerResponse.jsonUnsafe(payload.value, { headers: NO_STORE }),
      session.client.linkExpiresAt,
    );
  }),
);

/** What an environment serves of its threads to the environments linked to it. */
export const layer = Layer.mergeAll(
  streamRoute,
  historyRoute,
  itemRoute,
  controlRoute,
  sendRoute,
  interruptRoute,
  respondRoute,
);
