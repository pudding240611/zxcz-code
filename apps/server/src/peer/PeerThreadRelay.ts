import {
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
  type PeerLinkError,
  PeerLinkThreadControlAvailability,
  PeerLinkThreadControlError,
  type PeerLinkThreadControlRestriction,
  type PeerLinkThreadHistoryInput,
  type PeerLinkThreadInput,
  type PeerLinkThreadInterruptInput,
  PeerLinkThreadInterruptResult,
  type PeerLinkThreadItemInput,
  PeerLinkThreadReadError,
  type PeerLinkThreadRespondInput,
  PeerLinkThreadRespondResult,
  type PeerLinkThreadSendInput,
  PeerLinkThreadSendResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Sse from "effect/encoding/Sse";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { isProviderSignOutPrompt } from "../orchestration-v2/CommandPolicy.ts";
import * as PeerLinks from "./PeerLinks.ts";

const textEncoder = new TextEncoder();

/**
 * The linked environment sends a heartbeat every 20 seconds, so a stream this quiet has lost its
 * connection without closing it.
 */
const SILENT_STREAM_TIMEOUT = Duration.seconds(75);

/**
 * Relays a linked environment's thread to a client of this environment, over the link this
 * environment already holds. Reads stream the peer's own subscription; control actions (`send`,
 * `interrupt`, `respond`) forward bounded by the link's access level and `linkOrigin` fencing.
 */
export class PeerThreadRelay extends Context.Service<
  PeerThreadRelay,
  {
    /** A snapshot of the thread, then its live items, until the client or the peer ends it. */
    readonly subscribe: (
      input: PeerLinkThreadInput,
    ) => Stream.Stream<OrchestrationV2ThreadStreamItem, PeerLinkThreadReadError>;
    /** The turns before a snapshot's window, as the owner's client pages them. */
    readonly historyPage: (
      input: PeerLinkThreadHistoryInput,
    ) => Effect.Effect<OrchestrationV2ThreadHistoryPage, PeerLinkThreadReadError>;
    /** One item in full, for a row the reader opens. */
    readonly item: (
      input: PeerLinkThreadItemInput,
    ) => Effect.Effect<OrchestrationV2GetTurnItemResult, PeerLinkThreadReadError>;
    /** Effective control availability for a linked thread, evaluated upfront by hub and peer. */
    readonly controlState: (
      input: PeerLinkThreadInput,
    ) => Effect.Effect<PeerLinkThreadControlAvailability>;
    /** Sends a follow-up message to a linked environment's thread. */
    readonly send: (
      input: PeerLinkThreadSendInput,
    ) => Effect.Effect<PeerLinkThreadSendResult, PeerLinkThreadControlError>;
    /** Requests interrupting the active run on a linked environment's thread. */
    readonly interrupt: (
      input: PeerLinkThreadInterruptInput,
    ) => Effect.Effect<PeerLinkThreadInterruptResult, PeerLinkThreadControlError>;
    /** Responds to a pending approval or user-input request on a linked environment's thread. */
    readonly respond: (
      input: PeerLinkThreadRespondInput,
    ) => Effect.Effect<PeerLinkThreadRespondResult, PeerLinkThreadControlError>;
  }
>()("t3/peer/PeerThreadRelay") {}

const decodeStreamItem = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem)),
);
const decodeHistoryPage = Schema.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2ThreadHistoryPage),
);
const decodeItem = Schema.decodeUnknownEffect(Schema.toCodecJson(OrchestrationV2GetTurnItemResult));
const decodeSendResult = Schema.decodeUnknownEffect(Schema.toCodecJson(PeerLinkThreadSendResult));
const decodeInterruptResult = Schema.decodeUnknownEffect(
  Schema.toCodecJson(PeerLinkThreadInterruptResult),
);
const decodeRespondResult = Schema.decodeUnknownEffect(
  Schema.toCodecJson(PeerLinkThreadRespondResult),
);
const decodeControlAvailability = Schema.decodeUnknownEffect(
  Schema.toCodecJson(PeerLinkThreadControlAvailability),
);

const unavailableControl = (
  reason: PeerLinkThreadControlRestriction,
  label: string | null,
): PeerLinkThreadControlAvailability => ({
  canSend: false,
  canInterrupt: false,
  canApprove: false,
  canAnswerQuestions: false,
  reason,
  label,
});
const decodeRefusal = Schema.decodeUnknownOption(
  Schema.Struct({
    error: Schema.String,
    message: Schema.optionalKey(Schema.String),
  }),
);

const unreachable = (label: string, cause?: unknown) =>
  new PeerLinkThreadReadError({
    reason: "unreachable",
    label,
    message: `${label} did not answer.`,
    ...(cause === undefined ? {} : { cause }),
  });

const controlUnreachable = (label: string, cause?: unknown) =>
  new PeerLinkThreadControlError({
    reason: "unreachable",
    label,
    message: `${label} did not answer.`,
    ...(cause === undefined ? {} : { cause }),
  });

/** A link that cannot be used, as the client that asked hears it. */
const fromLinkError = (error: PeerLinkError, label: string) =>
  new PeerLinkThreadReadError({
    reason:
      error.reason === "disabled" ||
      error.reason === "unknown_link" ||
      error.reason === "expired" ||
      error.reason === "incompatible"
        ? error.reason
        : "unreachable",
    label,
    message: error.message,
    cause: error,
  });

const controlFromLinkError = (error: PeerLinkError, label: string) =>
  new PeerLinkThreadControlError({
    reason:
      error.reason === "disabled" ||
      error.reason === "unknown_link" ||
      error.reason === "expired" ||
      error.reason === "incompatible"
        ? error.reason
        : "unreachable",
    label,
    message: error.message,
    cause: error,
  });

/** The linked environment's refusal, as the client that asked hears it. */
const fromStatus = (status: number, code: string | undefined, label: string) => {
  if (status === 404 && code === "thread_not_found") {
    return new PeerLinkThreadReadError({
      reason: "thread_not_found",
      label,
      message: `That thread is no longer on ${label}.`,
    });
  }
  // An address that stopped serving the route, as after a downgrade there.
  if (status === 404) {
    return new PeerLinkThreadReadError({
      reason: "incompatible",
      label,
      message: `${label} runs a zxcz Code version that does not share its threads over a link. Update it to read its threads from here.`,
    });
  }
  if (status === 401 || status === 403) {
    return new PeerLinkThreadReadError({
      reason: "rejected",
      label,
      message:
        code === "linked_environments_off"
          ? `${label} has Linked environments turned off. Turn it on in its Settings → Labs.`
          : `${label} refused the read. Its link may have been revoked there; link it again.`,
    });
  }
  return unreachable(label, `HTTP ${status}`);
};

const controlFromStatus = (
  status: number,
  refusal: { readonly error: string; readonly message?: string } | undefined,
  label: string,
) => {
  const code = refusal?.error;
  if (status === 404 && code === "thread_not_found") {
    return new PeerLinkThreadControlError({
      reason: "thread_not_found",
      label,
      message: `That thread is no longer on ${label}.`,
    });
  }
  if (status === 404) {
    return new PeerLinkThreadControlError({
      reason: "incompatible",
      label,
      message: `${label} runs a zxcz Code version that does not accept thread control over a link. Update it to interact with its threads from here.`,
    });
  }
  if (status === 403 && code === "read_only_link") {
    return new PeerLinkThreadControlError({
      reason: "read_only",
      label,
      message: `The link to ${label} is read-only. Re-link with higher access to control its threads from here.`,
    });
  }
  if (status === 403 && code === "link_fenced") {
    return new PeerLinkThreadControlError({
      reason: "fenced",
      label,
      message: `The link to ${label} is below full access, so it can only control threads started through this link.`,
    });
  }
  if (status === 403 && code === "approval_requires_full_access") {
    return new PeerLinkThreadControlError({
      reason: "fenced",
      label,
      message:
        refusal?.message ??
        `Answering permission approvals on ${label} over a link requires a full-access link.`,
    });
  }
  if (status === 403 && code === "mode_limit_exceeded") {
    return new PeerLinkThreadControlError({
      reason: "fenced",
      label,
      message:
        refusal?.message ??
        `This thread's mode on ${label} exceeds the link's allowed mode ceiling.`,
    });
  }
  if (status === 403 && code === "provider_sign_out_not_allowed") {
    return new PeerLinkThreadControlError({
      reason: "rejected",
      label,
      message:
        refusal?.message ?? `Provider sign-out commands cannot be sent to ${label} over a link.`,
    });
  }
  if (status === 401 || status === 403) {
    return new PeerLinkThreadControlError({
      reason: "rejected",
      label,
      message:
        code === "linked_environments_off"
          ? `${label} has Linked environments turned off. Turn it on in its Settings → Labs.`
          : `${label} refused the action. Its link may have been revoked there; link it again.`,
    });
  }
  if (status === 400 || status === 413) {
    return new PeerLinkThreadControlError({
      reason: "invalid_request",
      label,
      message:
        refusal?.message ??
        (status === 413
          ? `The request body exceeded ${label}'s size limit.`
          : `${label} rejected the request.`),
    });
  }
  if (status >= 500) {
    return new PeerLinkThreadControlError({
      reason: "failed",
      label,
      message: refusal?.message ?? `${label} failed to apply the thread action.`,
      cause: `HTTP ${status}`,
    });
  }
  return controlUnreachable(label, `HTTP ${status}`);
};

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = PeerLinks.manualRedirectHttpClient(yield* HttpClient.HttpClient);
  const digest = yield* Effect.serviceOption(Digest.Digest);

  const namespaceClientRequestId = Effect.fn("PeerThreadRelay.namespaceClientRequestId")(function* (
    input: Pick<PeerLinkThreadSendInput, "environmentId" | "threadId" | "clientRequestId">,
  ) {
    if (input.clientRequestId === undefined) return undefined;
    const raw = `peer-link-relay:${input.environmentId}:${input.threadId}:${input.clientRequestId}`;
    if (Option.isNone(digest)) return input.clientRequestId.slice(0, 64);
    const hashed = yield* digest.value
      .digest(Digest.sha256, textEncoder.encode(raw))
      .pipe(Effect.option);
    return Option.isSome(hashed)
      ? Hex.encode(hashed.value).slice(0, 32)
      : input.clientRequestId.slice(0, 64);
  });

  /**
   * Asks the linked environment for `route` of the thread. The response stays open until the
   * scope closes, which is what ends a stream the client stopped listening to.
   */
  const open = Effect.fn("PeerThreadRelay.open")(function* (
    input: PeerLinkThreadInput,
    route: string,
    params: Record<string, string>,
  ): Effect.fn.Return<
    {
      readonly label: string;
      readonly response: HttpClientResponse.HttpClientResponse;
      /** How long the peer may take over the rest of an answer that is not a stream. */
      readonly timeout: Duration.Duration;
    },
    PeerLinkThreadReadError,
    Scope.Scope
  > {
    if (!(yield* links.enabled)) {
      return yield* new PeerLinkThreadReadError({
        reason: "disabled",
        label: null,
        message: PeerLinks.LINKED_ENVIRONMENTS_OFF,
      });
    }
    const link = yield* links.get(input.environmentId).pipe(
      Effect.mapError(
        (error) =>
          new PeerLinkThreadReadError({
            reason: "unreachable",
            label: null,
            message: "This environment could not read its links.",
            cause: error,
          }),
      ),
    );
    if (Option.isNone(link)) {
      return yield* new PeerLinkThreadReadError({
        reason: "unknown_link",
        label: null,
        message: "This environment is no longer linked to the one this thread is on.",
      });
    }
    const { label } = link.value;
    const resolved = yield* links
      .resolve(input.environmentId)
      .pipe(Effect.mapError((error) => fromLinkError(error, label)));
    if (resolved.capabilities.linkThreadStream !== true) {
      return yield* fromStatus(404, undefined, label);
    }
    const timeout = PeerLinks.probeTimeout(resolved.url);
    const query = new URLSearchParams({ thread: input.threadId, ...params });
    const response = yield* HttpClient.withScope(httpClient)
      .execute(
        HttpClientRequest.get(`${resolved.url}${route}?${query}`).pipe(
          HttpClientRequest.setHeaders({ authorization: `Bearer ${resolved.token}` }),
        ),
      )
      .pipe(
        // Bounds the headers only: an open stream stays quiet for as long as the thread does.
        Effect.timeout(timeout),
        Effect.mapError((error) => unreachable(label, error)),
        Effect.tapError((error) =>
          links.recordOutcome(input.environmentId, { error: error.message }),
        ),
      );
    if (response.status !== 200) {
      // A refusal whose body never arrives is still the refusal its status names.
      const refusal = yield* response.json.pipe(
        Effect.timeout(timeout),
        Effect.map(decodeRefusal),
        Effect.orElseSucceed(() => Option.none()),
      );
      const failure = fromStatus(response.status, Option.getOrUndefined(refusal)?.error, label);
      // A refusal is still an answer: the link reached the peer, except where it was turned away.
      yield* links.recordOutcome(input.environmentId, {
        error: failure.reason === "thread_not_found" ? null : failure.message,
      });
      return yield* failure;
    }
    yield* links.recordOutcome(input.environmentId, { error: null });
    // A peer renews a link each time it is used, and says when it now ends.
    const renewed = Option.flatMap(
      Option.fromNullishOr(response.headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
      DateTime.make,
    );
    if (Option.isSome(renewed)) yield* links.recordExpiry(input.environmentId, renewed.value);
    return { label, response, timeout };
  });

  const postControl = <A>(
    input: PeerLinkThreadInput,
    route: string,
    payload: unknown,
    decode: (body: unknown) => Effect.Effect<A, Schema.SchemaError>,
  ): Effect.Effect<A, PeerLinkThreadControlError> =>
    Effect.scoped(
      Effect.gen(function* () {
        if (!(yield* links.enabled)) {
          return yield* new PeerLinkThreadControlError({
            reason: "disabled",
            label: null,
            message: PeerLinks.LINKED_ENVIRONMENTS_OFF,
          });
        }
        const link = yield* links.get(input.environmentId).pipe(
          Effect.mapError(
            (error) =>
              new PeerLinkThreadControlError({
                reason: "unreachable",
                label: null,
                message: "This environment could not read its links.",
                cause: error,
              }),
          ),
        );
        if (Option.isNone(link)) {
          return yield* new PeerLinkThreadControlError({
            reason: "unknown_link",
            label: null,
            message: "This environment is no longer linked to the one this thread is on.",
          });
        }
        const { label, access } = link.value;
        if (access === "read-only") {
          return yield* controlFromStatus(403, { error: "read_only_link" }, label);
        }
        const resolved = yield* links
          .resolve(input.environmentId)
          .pipe(Effect.mapError((error) => controlFromLinkError(error, label)));
        if (resolved.capabilities.linkThreadControl !== true) {
          return yield* controlFromStatus(404, undefined, label);
        }
        const timeout = PeerLinks.probeTimeout(resolved.url);
        const response = yield* HttpClient.withScope(httpClient)
          .execute(
            HttpClientRequest.post(`${resolved.url}${route}`).pipe(
              HttpClientRequest.setHeaders({ authorization: `Bearer ${resolved.token}` }),
              HttpClientRequest.bodyJsonUnsafe(payload),
            ),
          )
          .pipe(
            Effect.timeout(timeout),
            Effect.mapError((error) => controlUnreachable(label, error)),
            Effect.tapError((error) =>
              links.recordOutcome(input.environmentId, { error: error.message }),
            ),
          );
        if (response.status !== 200) {
          const refusal = yield* response.json.pipe(
            Effect.timeout(timeout),
            Effect.map(decodeRefusal),
            Effect.orElseSucceed(() => Option.none()),
          );
          const failure = controlFromStatus(response.status, Option.getOrUndefined(refusal), label);
          const linkStillHealthy =
            failure.reason === "thread_not_found" ||
            failure.reason === "fenced" ||
            failure.reason === "read_only" ||
            failure.reason === "invalid_request";
          yield* links.recordOutcome(input.environmentId, {
            error: linkStillHealthy ? null : failure.message,
          });
          return yield* failure;
        }
        yield* links.recordOutcome(input.environmentId, { error: null });
        const renewed = Option.flatMap(
          Option.fromNullishOr(response.headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
          DateTime.make,
        );
        if (Option.isSome(renewed)) yield* links.recordExpiry(input.environmentId, renewed.value);
        return yield* response.json.pipe(
          Effect.timeout(timeout),
          Effect.flatMap(decode),
          Effect.mapError((error) => controlUnreachable(label, error)),
        );
      }),
    );

  const readJson = <A>(
    opened: ReturnType<typeof open>,
    decode: (body: unknown) => Effect.Effect<A, Schema.SchemaError>,
  ) =>
    opened.pipe(
      Effect.flatMap(({ label, response, timeout }) =>
        response.json.pipe(
          // A peer that sends headers and then stalls must not leave the read waiting.
          Effect.timeout(timeout),
          Effect.flatMap(decode),
          Effect.mapError((error) => unreachable(label, error)),
        ),
      ),
      Effect.scoped,
    );

  const subscribe: PeerThreadRelay["Service"]["subscribe"] = (input) =>
    Stream.unwrap(
      open(input, PEER_LINK_THREAD_STREAM_ROUTE, {}).pipe(
        Effect.map(({ label, response }) =>
          response.stream.pipe(
            Stream.timeoutOrElse({
              duration: SILENT_STREAM_TIMEOUT,
              orElse: () => Stream.fail(unreachable(label)),
            }),
            Stream.decodeText,
            Stream.pipeThroughChannel(Sse.decode()),
            // An item this version cannot read is skipped, as the owner's own client skips it.
            // That includes an event type from a newer peer, which cannot be encoded again.
            Stream.filterMap((event) => {
              const item = decodeStreamItem(event.data);
              return Option.isSome(item) && item.value.kind !== "unknown-event"
                ? Result.succeed(item.value)
                : Result.failVoid;
            }),
            Stream.mapError((error) =>
              error._tag === "PeerLinkThreadReadError" ? error : unreachable(label, error),
            ),
            // The peer closed the stream: the client hears it and asks again.
            Stream.concat(Stream.fail(unreachable(label))),
          ),
        ),
      ),
    ).pipe(Stream.withSpan("PeerThreadRelay.subscribe"));

  const controlState: PeerThreadRelay["Service"]["controlState"] = Effect.fn(
    "PeerThreadRelay.controlState",
  )(function* (input) {
    if (!(yield* links.enabled)) return unavailableControl("disabled", null);
    const link = yield* links.get(input.environmentId).pipe(Effect.option);
    if (Option.isNone(link) || Option.isNone(link.value)) {
      return unavailableControl("unknown_link", null);
    }
    const { label, access } = link.value.value;
    if (access === "read-only") return unavailableControl("read_only", label);
    const resolvedResult = yield* links.resolve(input.environmentId).pipe(Effect.result);
    if (Result.isFailure(resolvedResult)) {
      const reason = resolvedResult.failure.reason;
      return unavailableControl(
        reason === "disabled" ||
          reason === "unknown_link" ||
          reason === "expired" ||
          reason === "incompatible"
          ? reason
          : "unreachable",
        label,
      );
    }
    const resolved = resolvedResult.success;
    if (resolved.capabilities.linkThreadControl !== true) {
      return unavailableControl("incompatible", label);
    }
    // Older peers with `linkThreadControl` but without `linkThreadControlState` may serve SPA HTML
    // (HTTP 200) on unknown routes; skip probing `/control` and derive availability from link access.
    if (resolved.capabilities.linkThreadControlState !== true) {
      return {
        canSend: true,
        canInterrupt: true,
        canApprove: access === "full-access",
        canAnswerQuestions: true,
        reason: null,
        label,
      };
    }
    const timeout = PeerLinks.probeTimeout(resolved.url);
    const query = new URLSearchParams({ thread: input.threadId });
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const responseResult = yield* HttpClient.withScope(httpClient)
          .execute(
            HttpClientRequest.get(`${resolved.url}${PEER_LINK_THREAD_CONTROL_ROUTE}?${query}`).pipe(
              HttpClientRequest.setHeaders({ authorization: `Bearer ${resolved.token}` }),
            ),
          )
          .pipe(Effect.timeout(timeout), Effect.result);
        if (Result.isFailure(responseResult)) {
          return unavailableControl("unreachable", label);
        }
        const response = responseResult.success;
        if (response.status === 200) {
          const renewed = Option.flatMap(
            Option.fromNullishOr(response.headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
            DateTime.make,
          );
          if (Option.isSome(renewed)) yield* links.recordExpiry(input.environmentId, renewed.value);
          const decoded = yield* response.json.pipe(
            Effect.timeout(timeout),
            Effect.flatMap(decodeControlAvailability),
            Effect.option,
          );
          return Option.isSome(decoded)
            ? { ...decoded.value, label }
            : unavailableControl("unreachable", label);
        }
        const refusal = yield* response.json.pipe(
          Effect.timeout(timeout),
          Effect.map(decodeRefusal),
          Effect.orElseSucceed(() => Option.none()),
        );
        const code = Option.isSome(refusal) ? refusal.value.error : undefined;
        if (response.status === 404 && code === "thread_not_found") {
          return unavailableControl("thread_not_found", label);
        }
        // Older peers with `linkThreadControl` predating `/control` still accept control actions.
        if (response.status === 404) {
          return {
            canSend: true,
            canInterrupt: true,
            canApprove: access === "full-access",
            canAnswerQuestions: true,
            reason: null,
            label,
          };
        }
        if (response.status === 401 || response.status === 403) {
          return unavailableControl(
            code === "linked_environments_off" ? "disabled" : "rejected",
            label,
          );
        }
        return unavailableControl("unreachable", label);
      }),
    );
  });

  return PeerThreadRelay.of({
    subscribe,
    historyPage: Effect.fn("PeerThreadRelay.historyPage")((input) =>
      readJson(
        open(input, PEER_LINK_THREAD_HISTORY_ROUTE, { cursor: input.cursor }),
        decodeHistoryPage,
      ),
    ),
    item: Effect.fn("PeerThreadRelay.item")((input) =>
      readJson(open(input, PEER_LINK_THREAD_ITEM_ROUTE, { item: input.itemId }), decodeItem),
    ),
    controlState,
    send: Effect.fn("PeerThreadRelay.send")(function* (input) {
      if (isProviderSignOutPrompt({ text: input.message, attachments: [] })) {
        return yield* new PeerLinkThreadControlError({
          reason: "rejected",
          label: null,
          message: "Provider sign-out commands cannot be sent over a peer link.",
        });
      }
      const namespacedRequestId = yield* namespaceClientRequestId(input);
      return yield* postControl(
        input,
        PEER_LINK_THREAD_SEND_ROUTE,
        {
          threadId: input.threadId,
          message: input.message,
          ...(input.mode === undefined ? {} : { mode: input.mode }),
          ...(input.freshContext === undefined ? {} : { freshContext: input.freshContext }),
          ...(namespacedRequestId === undefined ? {} : { clientRequestId: namespacedRequestId }),
        },
        decodeSendResult,
      );
    }),
    interrupt: Effect.fn("PeerThreadRelay.interrupt")((input) =>
      postControl(
        input,
        PEER_LINK_THREAD_INTERRUPT_ROUTE,
        {
          threadId: input.threadId,
          ...(input.runId === undefined ? {} : { runId: input.runId }),
        },
        decodeInterruptResult,
      ),
    ),
    respond: Effect.fn("PeerThreadRelay.respond")((input) =>
      postControl(
        input,
        PEER_LINK_THREAD_RESPOND_ROUTE,
        {
          threadId: input.threadId,
          requestId: input.requestId,
          ...(input.decision === undefined ? {} : { decision: input.decision }),
          ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
          ...(input.answers === undefined ? {} : { answers: input.answers }),
        },
        decodeRespondResult,
      ),
    ),
  });
});

export const layer = Layer.effect(PeerThreadRelay, make);
