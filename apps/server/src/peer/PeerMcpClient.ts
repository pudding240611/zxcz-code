import {
  type EnvironmentId,
  OrchestratorMcpFailure,
  type PeerLinkError,
  type ProviderInteractionMode,
  type OrchestrationV2LinkedSender,
  type RuntimeMode,
} from "@t3tools/contracts";
import { scrubSecrets } from "@t3tools/shared/secretScrubber";
import { legacyT3ToolAlias } from "@t3tools/shared/zxczMcpToolPresentation";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { sanitizeUntrustedMcpText } from "../workspace/RemotePolicy.ts";
import { parseWorkspaceJson } from "../workspace/RemoteRevision.ts";
import * as PeerLinks from "./PeerLinks.ts";

/** The only MCP protocol version a zxcz Code `/mcp` registers. */
const PROTOCOL_VERSION = "2025-06-18";

/** A title can be any length; the header carrying it stays well under HTTP header limits. */
const SENDER_TITLE_MAX_LENGTH = 200;

/** The limits a call carries to the peer: the calling agent's modes here. */
export interface PeerCallLimits {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

/**
 * Calls a linked environment's zxcz Code MCP tools as this environment's outside
 * agent. Each call carries the calling agent's limits in `T3-Mode-Limit`, so
 * the peer enforces the narrower of those and the link's own access.
 */
export class PeerMcpClient extends Context.Service<
  PeerMcpClient,
  {
    /** Calls `tool` on the peer and decodes its structured result with `success`. */
    readonly call: <S extends Schema.Decoder<unknown>>(input: {
      readonly environmentId: EnvironmentId;
      readonly tool: string;
      readonly arguments: Record<string, unknown>;
      readonly limits: PeerCallLimits;
      /** The thread here the call is made for, sent as `T3-Sender-Thread`. */
      readonly sender?: OrchestrationV2LinkedSender;
      readonly success: S;
    }) => Effect.Effect<S["Type"], OrchestratorMcpFailure>;
  }
>()("t3/peer/PeerMcpClient") {}

const ToolCallResponse = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.Literal(1),
  result: Schema.optional(
    Schema.Struct({
      content: Schema.Array(
        Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
      ),
      structuredContent: Schema.optional(Schema.Unknown),
      isError: Schema.optional(Schema.Boolean),
    }),
  ),
  error: Schema.optional(Schema.Struct({ code: Schema.Number, message: Schema.String })),
});
const decodeToolCallResponse = Schema.decodeUnknownEffect(ToolCallResponse);
const decodeFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ code: OrchestratorMcpFailure.fields.code, message: Schema.String }),
  ),
);

/** A peer link problem, as the agent that asked hears it. */
const fromLinkError = (error: PeerLinkError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "unknown_link"
        ? "invalid_request"
        : error.reason === "expired" || error.reason === "incompatible"
          ? "capability_denied"
          : "orchestration_error",
    message: error.message,
  });

/** Not final, so a task already running there resumes once the beta is on there again. */
const linkedEnvironmentsOffThere = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message:
    "The linked environment has Linked environments turned off. Turn it on in its Settings → Labs.",
});

const peerLinkRevoked = new OrchestratorMcpFailure({
  code: "capability_denied",
  message:
    "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
});

const stoppedAnswering = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "The linked environment stopped answering.",
});

const MAX_PEER_RESPONSE_BYTES = 4 * 1024 * 1024;
const unexpectedResponse = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "The linked environment answered in an unexpected shape.",
});

const readToolResponse = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  const sse =
    response.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() ===
    "text/event-stream";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let buffer = "";
  let pendingCarriageReturn = false;
  let data: string[] = [];
  let matched: unknown;
  const inspectFrame = () => {
    const text = data.join("\n");
    data = [];
    if (text.trim() === "") return;
    const packet = parseWorkspaceJson(text);
    if (
      typeof packet === "object" &&
      packet !== null &&
      !Array.isArray(packet) &&
      "id" in packet &&
      packet.id === 1 &&
      !("method" in packet)
    ) {
      matched = packet;
    }
  };
  const consumeLine = (line: string) => {
    if (line === "") inspectFrame();
    else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
  };
  const consume = (chunk: string, done: boolean) => {
    if (!sse) {
      buffer += chunk;
      return;
    }
    if (pendingCarriageReturn) chunk = "\r" + chunk;
    pendingCarriageReturn = !done && chunk.endsWith("\r");
    if (pendingCarriageReturn) chunk = chunk.slice(0, -1);
    if (/\r(?!\n)/.test(chunk)) throw new SyntaxError("Invalid SSE delimiter.");
    const lines = chunk.replaceAll("\r\n", "\n").split("\n");
    for (let index = 0; index < lines.length - 1; index++) {
      if (matched !== undefined) break;
      consumeLine(buffer + lines[index]!);
      buffer = "";
    }
    buffer += lines.at(-1) ?? "";
    if (done && matched === undefined) {
      consumeLine(buffer);
      if (matched === undefined) inspectFrame();
    }
  };
  yield* response.stream.pipe(
    Stream.runForEachWhile((chunk) =>
      Effect.try({
        try: () => {
          bytes += chunk.byteLength;
          if (bytes > MAX_PEER_RESPONSE_BYTES) throw new RangeError("Peer response is too large.");
          consume(decoder.decode(chunk, { stream: true }), false);
          return matched === undefined || pendingCarriageReturn;
        },
        catch: () => unexpectedResponse,
      }),
    ),
  );
  const packet = yield* Effect.try({
    try: () => {
      if (matched !== undefined && !pendingCarriageReturn) return matched;
      consume(decoder.decode(), true);
      return sse ? matched : parseWorkspaceJson(buffer);
    },
    catch: () => unexpectedResponse,
  });
  if (typeof packet === "object" && packet !== null && "method" in packet) {
    return yield* unexpectedResponse;
  }
  const body = yield* decodeToolCallResponse(packet).pipe(
    Effect.mapError(() => unexpectedResponse),
  );
  if (body.result === undefined ? body.error === undefined : body.error !== undefined) {
    return yield* unexpectedResponse;
  }
  return body;
});

function scrubPeerText(text: string): string {
  return scrubSecrets(sanitizeUntrustedMcpText(text));
}

function scrubPeerValue(value: unknown, depth = 0): unknown {
  if (depth > 64) throw new RangeError("Peer response is too deeply nested.");
  if (typeof value === "string") return scrubPeerText(value);
  if (Array.isArray(value)) return value.map((child) => scrubPeerValue(child, depth + 1));
  if (value !== null && typeof value === "object") {
    const entries = new Map<string, unknown>();
    for (const [key, child] of Object.entries(value)) {
      const clean = scrubPeerText(key);
      if (entries.has(clean)) throw new SyntaxError("Ambiguous peer response.");
      entries.set(clean, scrubPeerValue(child, depth + 1));
    }
    return Object.fromEntries(entries);
  }
  return value;
}

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = PeerLinks.manualRedirectHttpClient(yield* HttpClient.HttpClient);
  // One MCP session per peer and address, reused across calls. The peer keeps
  // sessions in memory, so a restart there answers 404 and we start a new one.
  const sessions = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
  // Tracks peers running an older server whose wire names still use the `t3_` prefix.
  const legacyToolPeers = yield* Ref.make<ReadonlySet<string>>(new Set());

  const isToolNotFoundRpcError = (
    error: { readonly code: number; readonly message: string },
    toolName: string,
  ) => error.code === -32602 && error.message === `Tool '${toolName}' not found`;

  const post = (url: string, token: string, body: unknown, headers: Record<string, string>) =>
    httpClient.execute(
      HttpClientRequest.post(`${url}/mcp`).pipe(
        HttpClientRequest.setHeaders({
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          ...headers,
        }),
        HttpClientRequest.setBody(HttpBody.text(JSON.stringify(body), "application/json")),
      ),
    );

  // A peer that renews a used link says when it now ends; one that does not sends nothing.
  const recordLinkExpiry = (
    link: PeerLinks.ResolvedPeerLink["link"],
    headers: Readonly<Record<string, string>>,
  ) =>
    Option.match(
      Option.filter(
        Option.flatMap(
          Option.fromNullishOr(headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
          DateTime.make,
        ),
        (expiresAt) => !DateTime.Equivalence(expiresAt, link.expiresAt),
      ),
      {
        onNone: () => Effect.void,
        onSome: (expiresAt) => links.recordExpiry(link.environmentId, expiresAt),
      },
    );

  const openSession = Effect.fn("PeerMcpClient.openSession")(
    function* (
      { link, url, token }: PeerLinks.ResolvedPeerLink,
      limitHeader: Record<string, string>,
    ) {
      const initialized = yield* post(
        url,
        token,
        {
          jsonrpc: "2.0",
          id: 0,
          method: "initialize",
          params: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "zxcz-peer", version: "1" },
          },
        },
        limitHeader,
      );
      const sessionId = initialized.headers["mcp-session-id"];
      if (initialized.status === 401) return yield* peerLinkRevoked;
      if (initialized.status === 403) return yield* linkedEnvironmentsOffThere;
      if (initialized.status !== 200 || sessionId === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: `The linked environment refused to start an MCP session (HTTP ${initialized.status}).`,
        });
      }
      yield* recordLinkExpiry(link, initialized.headers);
      const acknowledged = yield* post(
        url,
        token,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { ...limitHeader, "mcp-session-id": sessionId, "mcp-protocol-version": PROTOCOL_VERSION },
      );
      if (acknowledged.status === 401) return yield* peerLinkRevoked;
      if (acknowledged.status === 403) return yield* linkedEnvironmentsOffThere;
      if (acknowledged.status < 200 || acknowledged.status >= 300) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: `The linked environment did not acknowledge the MCP session (HTTP ${acknowledged.status}).`,
        });
      }
      return sessionId;
    },
    // Only the handshake is bounded: a forwarded tool call may wait for minutes.
    (effect, { url }) => Effect.timeout(effect, PeerLinks.probeTimeout(url)),
  );

  const call: PeerMcpClient["Service"]["call"] = Effect.fn("PeerMcpClient.call")(
    function* (input) {
      const resolved = yield* links
        .resolve(input.environmentId)
        .pipe(Effect.mapError(fromLinkError));
      const limitHeader = {
        [McpInvocationContext.MODE_LIMIT_HEADER]: `${input.limits.runtimeMode}/${input.limits.interactionMode}`,
      };
      const senderHeader =
        input.sender === undefined
          ? {}
          : {
              [McpInvocationContext.SENDER_THREAD_HEADER]: [
                input.sender.environmentId,
                input.sender.threadId,
                // Whole code points, so a cut never leaves half an emoji for encodeURIComponent.
                Array.from(input.sender.title).slice(0, SENDER_TITLE_MAX_LENGTH).join(""),
              ]
                // encodeURIComponent throws on an unpaired surrogate, which a title can hold.
                .map((part) => encodeURIComponent(part.toWellFormed()))
                .join("/"),
            };
      const sessionKey = `${input.environmentId} ${resolved.url}`;
      const callOnce = (sessionId: string, toolName: string) =>
        post(
          resolved.url,
          resolved.token,
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: toolName, arguments: input.arguments },
          },
          {
            ...limitHeader,
            ...senderHeader,
            "mcp-session-id": sessionId,
            "mcp-protocol-version": PROTOCOL_VERSION,
          },
        );
      const executeToolCall = Effect.fnUntraced(function* (toolName: string) {
        const existing = (yield* Ref.get(sessions)).get(sessionKey);
        const sessionId = existing ?? (yield* openSession(resolved, limitHeader));
        // The initialized session outlives a tool request, including a long wait or cancellation.
        if (existing === undefined) {
          yield* Ref.update(sessions, (current) => new Map(current).set(sessionKey, sessionId));
        }
        let response = yield* callOnce(sessionId, toolName);
        if (response.status === 404) {
          const renewed = yield* openSession(resolved, limitHeader);
          yield* Ref.update(sessions, (current) => new Map(current).set(sessionKey, renewed));
          yield* Ref.update(legacyToolPeers, (current) => {
            if (!current.has(sessionKey)) return current;
            const next = new Set(current);
            next.delete(sessionKey);
            return next;
          });
          response = yield* callOnce(renewed, toolName);
        }
        if (response.status === 401) return yield* peerLinkRevoked;
        if (response.status === 403) return yield* linkedEnvironmentsOffThere;
        if (response.status !== 200) {
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: `The linked environment answered HTTP ${response.status}.`,
          });
        }
        yield* recordLinkExpiry(resolved.link, response.headers);
        return yield* readToolResponse(response);
      });
      const legacyAlias = legacyT3ToolAlias(input.tool);
      const preferLegacy =
        legacyAlias !== undefined && (yield* Ref.get(legacyToolPeers)).has(sessionKey);
      const primaryTool = preferLegacy ? legacyAlias : input.tool;
      let body = yield* executeToolCall(primaryTool);
      if (
        body.error !== undefined &&
        legacyAlias !== undefined &&
        isToolNotFoundRpcError(body.error, primaryTool)
      ) {
        const fallbackTool = preferLegacy ? input.tool : legacyAlias;
        const retried = yield* executeToolCall(fallbackTool);
        if (retried.error === undefined || !isToolNotFoundRpcError(retried.error, fallbackTool)) {
          body = retried;
          yield* Ref.update(legacyToolPeers, (current) => {
            const next = new Set(current);
            if (preferLegacy) next.delete(sessionKey);
            else next.add(sessionKey);
            return next;
          });
        }
      }
      if (body.error !== undefined) {
        return Result.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: scrubPeerText(body.error.message),
          }),
        );
      }
      if (body.result === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The linked environment returned no result.",
        });
      }
      const text = body.result.content.map((part) => part.text ?? "").join("");
      if (body.result.isError === true) {
        // A refusal keeps the peer's own code, so the agent sees why it was refused.
        const refused = decodeFailure(text);
        return Result.fail(
          refused._tag === "Some"
            ? new OrchestratorMcpFailure({
                code: refused.value.code,
                message: scrubPeerText(refused.value.message),
              })
            : new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: scrubPeerText(text) || "The linked environment refused the call.",
              }),
        );
      }
      const clean = yield* Effect.try({
        try: () => scrubPeerValue(parseWorkspaceJson(text)),
        catch: () => unexpectedResponse,
      });
      const { success } = input;
      return yield* Schema.decodeUnknownEffect(success)(clean).pipe(
        Effect.map(Result.succeed),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message:
                "The linked environment's answer did not match this version. Update both environments.",
            }),
        ),
      );
    },
    (effect, input) =>
      effect.pipe(
        Effect.tapError((error) =>
          links.recordOutcome(input.environmentId, { error: error.message }),
        ),
        // A refusal is still an answer: the link works, so only this call fails.
        Effect.tap(() => links.recordOutcome(input.environmentId, { error: null })),
        // Recorded above with the transport's own message; the agent hears it plainly.
        Effect.catchTags({
          HttpClientError: () => Effect.fail(stoppedAnswering),
          TimeoutError: () => Effect.fail(stoppedAnswering),
        }),
        Effect.flatMap(Effect.fromResult),
      ),
  );

  return PeerMcpClient.of({ call });
});

export const layer = Layer.effect(PeerMcpClient, make);
