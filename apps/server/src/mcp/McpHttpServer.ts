import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import type * as Types from "effect/Types";
import { AiError, McpProtocol, McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import {
  AuthOrchestrationOperateScope,
  AuthSessionId,
  DeviceToolError,
  OrchestratorMcpFailure,
  PreviewAutomationError,
  ProviderInteractionMode,
  type RunId,
  RuntimeMode,
  OrchestrationV2LinkedSender,
  ThreadId,
} from "@t3tools/contracts";

import packageJson from "../../package.json" with { type: "json" };
import { parseBearerToken } from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import { DirectEndpoints } from "../environment/DirectEndpoints.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as HtmlRender from "../htmlRender/HtmlRender.ts";
import * as MilestoneEvents from "../milestones/MilestoneEvents.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as PullRequestWatchService from "../pullRequest/PullRequestWatchService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import {
  type AgentThread,
  agentToolProperties,
  handoffSettings,
  MAX_REPORTED_DEPTH,
  toolOutcome,
} from "../telemetry/ProviderDimensions.ts";
import {
  advertisedJsonSchema,
  canonicalizeJsonSchema,
  compareStableKey,
} from "./advertisedJsonSchema.ts";
import * as McpClientInput from "./McpClientInput.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as MemoryHandlers from "./toolkits/memory/handlers.ts";
import { MemoryToolkit, isMemoryTool } from "./toolkits/memory/tools.ts";
import * as PrivateMemoryThreads from "../memory/PrivateMemoryThreads.ts";
import * as McpToolExposure from "./McpToolExposure.ts";
import * as McpWebhookTransport from "./McpWebhookTransport.ts";
import { HTML_RENDER_TOOL_NAME } from "@t3tools/shared/htmlRender";
import {
  compactT3McpToolOutput,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  MAX_TOOL_OUTPUT_IMAGES,
} from "@t3tools/shared/toolOutput";
import {
  resolveLegacyT3ToolAlias,
  resolveT3McpToolId,
} from "@t3tools/shared/zxczMcpToolPresentation";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  MCP_TOOL_EXPOSURE_HEADER,
  parseMcpToolExposureMode,
} from "@t3tools/provider-core/server/mcpSession";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import * as PreviewControlsHandlers from "./toolkits/previewControls/handlers.ts";
import * as FeedbackHandlers from "./toolkits/feedback/handlers.ts";
import { FeedbackToolkit } from "./toolkits/feedback/tools.ts";
import * as Feedback from "../feedback/FeedbackService.ts";
import { EnvironmentToolkit } from "./toolkits/environment/tools.ts";
import * as EnvironmentHandlers from "./toolkits/environment/handlers.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";
import * as ThemeHandlers from "./toolkits/theme/handlers.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import * as ProjectHandlers from "./toolkits/project/handlers.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import * as AttachmentHandlers from "./toolkits/attachment/handlers.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { ProposalsToolkit } from "./toolkits/proposals/tools.ts";
import * as ProposalsHandlers from "./toolkits/proposals/handlers.ts";
import { WorkflowToolkit } from "./toolkits/workflow/tools.ts";
import * as WorkflowHandlers from "./toolkits/workflow/handlers.ts";
import * as ThreadHandlers from "./toolkits/thread/handlers.ts";
import * as ThreadMetadataMcpService from "./ThreadMetadataMcpService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  isRemotePlaceholderPath,
  isRemoteProjectOrPlaceholder,
  loadBindings,
  RemoteRoutes,
  unavailable,
} from "../workspace/RemoteBinding.ts";
import {
  isMcpResultErrorEnvelope,
  isRemoteWriteTool,
  REMOTE_ORCHESTRATION_TOOL_SET,
} from "../workspace/RemotePolicy.ts";
import { parseWorkspaceJson } from "../workspace/RemoteRevision.ts";
import {
  defaultTurnTaintGuard,
  isUntrustedRemoteContentTool,
  resolveTurnAttributionEffect,
  runWithTurnNonce,
  TurnTaintGuard,
} from "../workspace/TurnTaintGuard.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import * as OrchestratorHandlers from "./toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import * as PreviewHandlers from "./toolkits/preview/handlers.ts";
import {
  PreviewSnapshotTool,
  PreviewSnapshotToolkit,
  PreviewStandardToolkit,
} from "./toolkits/preview/tools.ts";
import * as WorktreeHandlers from "./toolkits/worktree/handlers.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";
import * as WorktreeMcpService from "./WorktreeMcpService.ts";
import * as PullRequestsHandlers from "./toolkits/pullRequests/handlers.ts";
import * as ToolSearchHandlers from "./toolkits/toolSearch/handlers.ts";
import { ToolSearchToolkit } from "./toolkits/toolSearch/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import * as IssuesHandlers from "./toolkits/issues/handlers.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import * as DeviceHandlers from "./toolkits/device/handlers.ts";
import {
  DeviceScreenshotTool,
  DeviceScreenshotToolkit,
  DeviceStandardToolkit,
} from "./toolkits/device/tools.ts";
import * as HtmlHandlers from "./toolkits/html/handlers.ts";
import { MessageToolkit } from "./toolkits/message/tools.ts";
import * as MessageHandlers from "./toolkits/message/handlers.ts";
import { HtmlPreviewTool, HtmlPreviewToolkit, HtmlRenderToolkit } from "./toolkits/html/tools.ts";
import { MCP_HTTP_PATH } from "../httpCors.ts";
import { requestUrl } from "../requestUrl.ts";
import { routineSpan } from "@t3tools/shared/observability";

const mcpResourceMetadataUrl = (request: HttpServerRequest.HttpServerRequest) =>
  requestUrl(request).pipe(
    Option.map((url) => `${url.origin}/.well-known/oauth-protected-resource/mcp`),
  );

const SINGLE_VALUE_SENSITIVE_HEADERS = new Set([
  "host",
  "origin",
  "authorization",
  "content-type",
  "content-encoding",
  "mcp-session-id",
  "mcp-protocol-version",
  "mcp-method",
  "mcp-name",
  "t3-mode-limit",
  "t3-sender-thread",
  MCP_TOOL_EXPOSURE_HEADER,
  "x-zxcz-action-id",
  "x-zxcz-parent-action-id",
]);

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);
const LOOPBACK_REMOTE_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const isSingleValueMcpHeader = (lowerName: string): boolean =>
  SINGLE_VALUE_SENSITIVE_HEADERS.has(lowerName) || lowerName.startsWith("x-zxcz-mcp-");

const isCommaDisallowedHeader = (lowerName: string): boolean =>
  lowerName === "mcp-session-id" ||
  lowerName === "mcp-protocol-version" ||
  lowerName === "mcp-method" ||
  lowerName === "mcp-name" ||
  lowerName === "t3-mode-limit" ||
  lowerName === "t3-sender-thread" ||
  lowerName === MCP_TOOL_EXPOSURE_HEADER ||
  lowerName === "x-zxcz-action-id" ||
  lowerName === "x-zxcz-parent-action-id" ||
  lowerName.startsWith("x-zxcz-mcp-");

function findDuplicateSensitiveHeader(
  request: HttpServerRequest.HttpServerRequest,
): string | undefined {
  const source = request.source as
    | { readonly rawHeaders?: ReadonlyArray<string> | undefined }
    | undefined;
  if (Array.isArray(source?.rawHeaders)) {
    const seen = new Set<string>();
    for (let index = 0; index < source.rawHeaders.length; index += 2) {
      const rawName = source.rawHeaders[index];
      if (typeof rawName !== "string") continue;
      const lower = rawName.toLowerCase();
      if (!isSingleValueMcpHeader(lower)) continue;
      if (seen.has(lower)) return lower;
      seen.add(lower);
    }
  }
  for (const [name, value] of Object.entries(request.headers)) {
    if (typeof value !== "string") continue;
    const lower = name.toLowerCase();
    if (isCommaDisallowedHeader(lower) && value.includes(",")) {
      return lower;
    }
  }
  return undefined;
}

function parseValidatedHostHeader(
  rawHost: string,
): { readonly hostname: string; readonly authority: string } | undefined {
  const trimmed = rawHost.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 255 ||
    /[\s@\\/?#,\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return undefined;
  }
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (parsed.username !== "" || parsed.password !== "" || parsed.pathname !== "/") {
      return undefined;
    }
    const normalizedInput = trimmed.toLowerCase().replace(/:80$/, "");
    if (parsed.host.toLowerCase() !== normalizedInput) {
      return undefined;
    }
    return { hostname: parsed.hostname.toLowerCase(), authority: normalizedInput };
  } catch {
    return undefined;
  }
}

const MCP_METHODS_WITH_NAME = new Set([
  "tools/call",
  "prompts/get",
  "events/poll",
  "events/stream",
  "events/subscribe",
  "events/unsubscribe",
]);

const MCP_METHODS_WITH_URI = new Set([
  "resources/read",
  "resources/subscribe",
  "resources/unsubscribe",
]);

function validateMcpRoutingHeaders(
  message: unknown,
  headers: Readonly<Record<string, string>>,
): HttpServerResponse.HttpServerResponse | undefined {
  const methodHeader = headers["mcp-method"];
  const nameHeader = headers["mcp-name"];
  if (methodHeader === undefined && nameHeader === undefined) return undefined;
  const body = Predicate.isObject(message) && !Array.isArray(message) ? message : undefined;
  const method = body?.method;
  const params =
    Predicate.isObject(body?.params) && !Array.isArray(body.params) ? body.params : undefined;
  const name =
    typeof method !== "string"
      ? undefined
      : MCP_METHODS_WITH_NAME.has(method)
        ? params?.name
        : MCP_METHODS_WITH_URI.has(method)
          ? params?.uri
          : undefined;
  if (
    body?.jsonrpc === "2.0" &&
    typeof method === "string" &&
    method.length > 0 &&
    (methodHeader === undefined || methodHeader === method) &&
    (nameHeader === undefined ||
      (typeof name === "string" &&
        name.length > 0 &&
        McpServer.decodeNameHeader(nameHeader) === name))
  ) {
    return undefined;
  }
  const id = body?.id;
  return HttpServerResponse.jsonUnsafe(
    {
      jsonrpc: "2.0",
      id: typeof id === "string" || typeof id === "number" ? id : null,
      error: { code: -32020, message: "MCP routing headers do not match the request." },
    },
    { status: 400, headers: { "cache-control": "no-store" } },
  );
}

function isDirectLoopbackTransport(request: HttpServerRequest.HttpServerRequest): boolean {
  const source = request.source as
    | {
        readonly socket?: {
          readonly remoteAddress?: string | undefined;
          readonly localAddress?: string | undefined;
        };
      }
    | undefined;
  const remoteAddress = source?.socket?.remoteAddress;
  if (typeof remoteAddress === "string" && remoteAddress.length > 0) {
    return LOOPBACK_REMOTE_ADDRESSES.has(remoteAddress);
  }
  // Web Request fixtures without a Node socket still expose their target URL.
  if (typeof request.url === "string" && /^https?:\/\//i.test(request.url)) {
    try {
      return LOOPBACK_HOSTNAMES.has(new URL(request.url).hostname.toLowerCase());
    } catch {
      return false;
    }
  }
  return false;
}

function hasDisallowedContentType(contentType: string): boolean {
  const segments = contentType.split(";");
  const mediaType = segments[0]?.trim() ?? "";
  // Reject comma-joined duplicate media types (e.g. `application/json, text/plain`).
  if (mediaType.includes(",")) {
    return true;
  }
  for (const part of segments.slice(1)) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx < 0) continue;
    const key = trimmed.slice(0, eqIdx).trim().toLowerCase();
    if (key !== "charset") continue;
    const rawValue = trimmed
      .slice(eqIdx + 1)
      .trim()
      .replace(/^"(.*)"$/, "$1")
      .trim()
      .toLowerCase();
    if (rawValue !== "utf-8" && rawValue !== "utf8") {
      return true;
    }
  }
  return false;
}

/**
 * Enforces MCP HTTP transport anti-DNS-rebinding, single-value header, and
 * parser-differential guards before credential verification.
 */
export function validateMcpHttpTransportGuards(
  request: HttpServerRequest.HttpServerRequest,
  options?: {
    readonly allowNonLoopbackHost?: boolean | undefined;
    readonly allowedHosts?: ReadonlySet<string> | undefined;
  },
): HttpServerResponse.HttpServerResponse | undefined {
  const noStore = { "cache-control": "no-store" };

  // Refuse any browser Origin (including `Origin: null` and non-loopback origins) before credentials.
  if (request.headers.origin !== undefined) {
    return HttpServerResponse.empty({ status: 403, headers: noStore });
  }

  // Reject duplicate sensitive / MCP protocol headers to prevent header smuggling.
  const duplicateHeader = findDuplicateSensitiveHeader(request);
  if (duplicateHeader !== undefined) {
    return HttpServerResponse.jsonUnsafe(
      {
        error: "duplicate_header",
        message: `Duplicate ${duplicateHeader} header is not permitted on MCP transport.`,
      },
      { status: 400, headers: noStore },
    );
  }

  // Validate Host syntax and block non-loopback Host headers on loopback transport (DNS rebinding),
  // permitting only loopback hosts or server-configured trusted hostnames (e.g. Tailscale Serve).
  const source = request.source as
    | {
        readonly rawHeaders?: ReadonlyArray<string>;
        readonly socket?: { readonly localAddress?: string };
      }
    | undefined;
  const effectiveHost =
    request.headers.host ?? (source instanceof Request ? URL.parse(source.url)?.host : undefined);
  let rawHost = effectiveHost;
  if (source?.rawHeaders !== undefined) {
    const index = source.rawHeaders.findIndex(
      (value, index) => index % 2 === 0 && value.toLowerCase() === "host",
    );
    rawHost = index === -1 ? undefined : source.rawHeaders[index + 1];
    if (rawHost === undefined) return HttpServerResponse.empty({ status: 403, headers: noStore });
  }
  if (rawHost !== undefined) {
    const parsedHost = parseValidatedHostHeader(rawHost);
    if (
      parsedHost === undefined ||
      (effectiveHost !== undefined &&
        parseValidatedHostHeader(effectiveHost)?.authority !== parsedHost.authority)
    ) {
      return HttpServerResponse.jsonUnsafe(
        { error: "invalid_host", message: "Malformed or inconsistent Host header." },
        { status: 403, headers: noStore },
      );
    }
    const localAddress = source?.socket?.localAddress?.toLowerCase();
    const localHost = localAddress?.startsWith("::ffff:")
      ? localAddress.slice("::ffff:".length)
      : localAddress?.includes(":")
        ? "[" + localAddress + "]"
        : localAddress;
    const isTrustedHost =
      LOOPBACK_HOSTNAMES.has(parsedHost.hostname) ||
      parsedHost.hostname === localHost ||
      options?.allowedHosts?.has(parsedHost.hostname) === true;
    if (options?.allowNonLoopbackHost !== true && !isTrustedHost) {
      return HttpServerResponse.jsonUnsafe(
        {
          error: "dns_rebinding_blocked",
          message: "Host header is not authorized for this MCP transport.",
        },
        { status: 403, headers: noStore },
      );
    }
  }

  // Reject HTTP Upgrade to prevent protocol-confusion / smuggling attacks.
  if (request.headers.upgrade !== undefined) {
    return HttpServerResponse.jsonUnsafe(
      {
        error: "upgrade_not_allowed",
        message: "HTTP Upgrade is not permitted on MCP transport.",
      },
      { status: 400, headers: noStore },
    );
  }

  // Reject non-identity Content-Encoding to prevent parser differentials and decompression bombs.
  if (request.headers["content-encoding"] !== undefined) {
    const encoding = request.headers["content-encoding"].trim().toLowerCase();
    if (encoding !== "identity") {
      return HttpServerResponse.jsonUnsafe(
        {
          error: "unsupported_content_encoding",
          message: "Only identity Content-Encoding is supported on MCP transport.",
        },
        { status: 415, headers: noStore },
      );
    }
  }

  // Reject duplicate media types and non-UTF-8 charsets in Content-Type.
  if (
    request.headers["content-type"] !== undefined &&
    hasDisallowedContentType(request.headers["content-type"])
  ) {
    return HttpServerResponse.jsonUnsafe(
      {
        error: "unsupported_charset",
        message: "Only UTF-8 charset and a single media type are supported on MCP transport.",
      },
      { status: 415, headers: noStore },
    );
  }

  return undefined;
}

function escapeQuotedAuthParam(value: string): string {
  return value.replace(/["\\\r\n]/g, " ").trim();
}

/** Builds an OAuth 2.1 / RFC 6750 §3.1 `403 insufficient_scope` WWW-Authenticate header value. */
export function buildInsufficientScopeChallenge(input: {
  readonly request: HttpServerRequest.HttpServerRequest;
  readonly requiredScopes: ReadonlyArray<string>;
  readonly description?: string | undefined;
}): string {
  const metadataUrl = Option.getOrUndefined(mcpResourceMetadataUrl(input.request));
  const scopeValue = input.requiredScopes
    .map((scope) => scope.trim())
    .filter((scope) => scope.length > 0)
    .join(" ");
  const params = [
    ...(metadataUrl === undefined ? [] : [`resource_metadata="${metadataUrl}"`]),
    'error="insufficient_scope"',
    ...(scopeValue.length > 0 ? [`scope="${escapeQuotedAuthParam(scopeValue)}"`] : []),
    ...(input.description !== undefined && input.description.trim().length > 0
      ? [`error_description="${escapeQuotedAuthParam(input.description)}"`]
      : []),
  ];
  return `Bearer ${params.join(", ")}`;
}

/** Returns an OAuth 2.1 `403 Forbidden` step-up challenge response with `WWW-Authenticate`. */
export function insufficientScopeResponse(input: {
  readonly request: HttpServerRequest.HttpServerRequest;
  readonly requiredScopes: ReadonlyArray<string>;
  readonly description?: string | undefined;
}): HttpServerResponse.HttpServerResponse {
  const message =
    input.description ?? "Additional OAuth scope is required to perform this operation.";
  return HttpServerResponse.jsonUnsafe(
    {
      error: "insufficient_scope",
      scope: input.requiredScopes.join(" "),
      message,
    },
    {
      status: 403,
      headers: {
        "cache-control": "no-store",
        "www-authenticate": buildInsufficientScopeChallenge(input),
      },
    },
  );
}

/** Launched agents cannot open OAuth browsers; OAuth would mint credentials outliving their session. */
const unauthorized = (input: {
  readonly request: HttpServerRequest.HttpServerRequest;
  readonly presentedToken: boolean;
  readonly offerOAuth: boolean;
}) => {
  const metadataUrl = input.offerOAuth
    ? Option.getOrUndefined(mcpResourceMetadataUrl(input.request))
    : undefined;
  const challenge = [
    "Bearer",
    [
      ...(metadataUrl === undefined ? [] : [`resource_metadata="${metadataUrl}"`]),
      ...(input.presentedToken ? ['error="invalid_token"'] : []),
    ].join(", "),
  ]
    .filter((part) => part.length > 0)
    .join(" ");
  return HttpServerResponse.jsonUnsafe(
    {
      error: "invalid_mcp_credential",
      message: "A valid workspace MCP credential is required.",
    },
    {
      status: 401,
      headers: {
        "cache-control": "no-store",
        "www-authenticate": challenge,
      },
    },
  );
};

export class McpClientAuthenticator extends Context.Service<
  McpClientAuthenticator,
  {
    readonly authenticate: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<McpInvocationContext.McpInvocationScope | undefined>;
  }
>()("t3/mcp/McpHttpServer/McpClientAuthenticator") {}

type AuthenticatedHttpEffect = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  Types.unhandled,
  McpInvocationContext.McpInvocationContext | HttpServerRequest.HttpServerRequest
>;

type McpAuthMiddleware = (
  httpEffect: AuthenticatedHttpEffect,
) => Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  Types.unhandled,
  HttpServerRequest.HttpServerRequest
>;

const normalizeMcpHttpResponse = (
  response: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse => {
  const bodyIsEmpty =
    response.body._tag === "Empty" ||
    (response.body._tag === "Uint8Array" && response.body.contentLength === 0) ||
    (response.body._tag === "Raw" && response.body.contentLength === 0);
  return response.status === 200 && bodyIsEmpty
    ? HttpServerResponse.setStatus(response, 202)
    : response;
};

const linkedPeerSchemas = new Map<string, ReturnType<typeof advertisedJsonSchema>>(
  [ProjectToolkit.tools.thread_launch, OrchestratorToolkit.tools.thread_send].map(
    (tool) => [tool.name, advertisedJsonSchema(tool, { linkedPeer: true })] as const,
  ),
);

// Both protocol adapters project the same core list onto their wire format and accept legacy `t3_*` call aliases.
const withLinkedPeerSchemas = <P extends McpProtocol.ProtocolAdapter>(protocol: P): P => ({
  ...protocol,
  installHandlers: <E, ACall, ECall>(
    core: {
      readonly tools: {
        readonly list: (invocation: unknown) => Effect.Effect<ReadonlyArray<McpSchema.Tool>, E>;
        readonly call: (
          call: { readonly name: string; readonly arguments: Record<string, unknown> },
          invocation: unknown,
          beforeHandle?: unknown,
        ) => Effect.Effect<ACall, ECall>;
      };
    },
    lifecycle: Parameters<P["installHandlers"]>[1],
    target: Parameters<P["installHandlers"]>[2],
  ) =>
    // @effect-diagnostics-next-line anyUnknownInErrorContext:off - The public MCP protocol type erases its handler requirements.
    protocol.installHandlers(
      {
        ...core,
        tools: {
          ...core.tools,
          list: Effect.fn("McpHttpServer.listTools")(function* (invocation: unknown) {
            const tools = yield* core.tools.list(invocation);
            const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
            const linked = Option.getOrUndefined(scope)?.client?.linked === true;
            return tools
              .map((tool) => {
                if (!linked) return tool;
                const inputSchema = linkedPeerSchemas.get(tool.name);
                return inputSchema === undefined
                  ? tool
                  : new McpSchema.Tool({ ...tool, inputSchema });
              })
              .toSorted((a, b) => compareStableKey(a.name, b.name));
          }),
          call: (
            call: { readonly name: string; readonly arguments: Record<string, unknown> },
            invocation: unknown,
            beforeHandle?: unknown,
          ) => {
            const resolvedName = resolveLegacyT3ToolAlias(call.name);
            if (resolvedName === call.name) {
              return core.tools.call(call, invocation, beforeHandle);
            }
            return core.tools.call({ ...call, name: resolvedName }, invocation, beforeHandle).pipe(
              Effect.mapError((error) =>
                typeof error === "object" &&
                error !== null &&
                "_tag" in error &&
                error._tag === "ToolNotFound"
                  ? (Object.assign(Object.create(Object.getPrototypeOf(error)), error, {
                      name: call.name,
                    }) as ECall)
                  : error,
              ),
            );
          },
        },
      },
      lifecycle,
      target,
    ),
});

// The first protocol is the fallback for clients that offer an unknown version.
const mcpProtocols = [
  withLinkedPeerSchemas(McpProtocol.v2025_06_18),
  withLinkedPeerSchemas(McpProtocol.v2026_07_28),
] as const;

/**
 * Effect answers 400 to a notification a sessionless protocol does not define, because it requires
 * `_meta` before it checks the method. The Go MCP SDK still sends `notifications/roots/list_changed`
 * there and closes its connection on that 400. Remove once Effect ignores undefined notifications.
 */
const isUndefinedNotification = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const method = request.headers["mcp-method"];
  const protocol = mcpProtocols.find(
    (candidate) => candidate.protocolVersion === request.headers["mcp-protocol-version"],
  );
  if (
    request.method !== "POST" ||
    protocol?.runtime._tag !== "Stateless" ||
    !method?.startsWith("notifications/") ||
    protocol.clientRpcs.requests.has(method)
  ) {
    return false;
  }
  const message = yield* Effect.orElseSucceed(request.json, () => undefined);
  return (
    Predicate.isReadonlyObject(message) &&
    message.jsonrpc === "2.0" &&
    message.method === method &&
    !Predicate.hasProperty(message, "id")
  );
});

// Session tokens are `<payload>.<signature>`; registry tokens are a bare base64url secret.
const looksLikeProviderToken = (token: string) => token.length > 0 && !token.includes(".");

const decodeModeLimit = Schema.decodeUnknownOption(
  Schema.Struct({ runtimeMode: RuntimeMode, interactionMode: ProviderInteractionMode }),
);
const parseModeLimit = (value: string) => {
  const [runtimeMode, interactionMode, ...rest] = value.trim().split("/");
  return rest.length === 0 ? decodeModeLimit({ runtimeMode, interactionMode }) : Option.none();
};

const invalidModeLimit = HttpServerResponse.jsonUnsafe(
  {
    error: "invalid_mode_limit",
    message: "T3-Mode-Limit must be <runtimeMode>/<interactionMode>, e.g. auto/default.",
  },
  { status: 400, headers: { "cache-control": "no-store" } },
);

/** Applies a client's requested mode limit; undefined when the header is malformed. */
const withModeLimit = (
  invocation: McpInvocationContext.McpInvocationScope,
  request: HttpServerRequest.HttpServerRequest,
): McpInvocationContext.McpInvocationScope | undefined => {
  const header = request.headers[McpInvocationContext.MODE_LIMIT_HEADER];
  if (header === undefined || invocation.client === undefined) return invocation;
  const limit = parseModeLimit(header);
  return Option.isNone(limit)
    ? undefined
    : { ...invocation, client: { ...invocation.client, narrowedTo: limit.value } };
};

const decodeSenderThread = Schema.decodeUnknownOption(OrchestrationV2LinkedSender);

/** Records the thread a linked environment calls for; a malformed header only loses the name. */
const withSenderThread = (
  invocation: McpInvocationContext.McpInvocationScope,
  request: HttpServerRequest.HttpServerRequest,
): McpInvocationContext.McpInvocationScope => {
  const header = request.headers[McpInvocationContext.SENDER_THREAD_HEADER];
  if (header === undefined || invocation.client?.linked !== true) return invocation;
  const [environmentId, threadId, title, ...rest] = header.trim().split("/");
  if (environmentId === undefined || threadId === undefined || title === undefined)
    return invocation;
  if (rest.length > 0) return invocation;
  let decoded: Option.Option<OrchestrationV2LinkedSender>;
  try {
    decoded = decodeSenderThread({
      environmentId: decodeURIComponent(environmentId),
      threadId: decodeURIComponent(threadId),
      title: decodeURIComponent(title),
    });
  } catch {
    return invocation;
  }
  return Option.isNone(decoded)
    ? invocation
    : { ...invocation, client: { ...invocation.client, senderThread: decoded.value } };
};

// The Linked environments beta is off here: links wait until it is on again.
const linkedEnvironmentsOff = HttpServerResponse.jsonUnsafe(
  {
    error: "linked_environments_off",
    message: "Linked environments is off on this machine. Turn it on in its Settings → Labs.",
  },
  { status: 403, headers: { "cache-control": "no-store" } },
);

interface McpServerRef {
  current: McpServer.McpServer["Service"] | undefined;
}

const makeMcpAuthMiddleware = Effect.fn("McpHttpServer.makeAuthMiddleware")(function* (
  serverRef: McpServerRef,
) {
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const clients = yield* Effect.serviceOption(McpClientAuthenticator);
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const runtimeModeCeiling = serverSettings.managedPolicy?.limits?.maxRuntimeMode;
  const settingsFlags = serverSettings.getSettings.pipe(
    Effect.map((settings) => ({
      linkedEnvironments: settings.linkedEnvironmentsEnabled,
      agentFeedback: settings.agentFeedback.mode,
      workflows: settings.workflowsEnabled,
    })),
    Effect.orElseSucceed(() => ({
      linkedEnvironments: false,
      agentFeedback: "off" as const,
      workflows: false,
    })),
  );
  const pullRequests = yield* Effect.serviceOption(PullRequestService.PullRequestService);
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathService = yield* Effect.serviceOption(Path.Path);
  const threads = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
  const turnTaintGuard = Option.getOrElse(
    yield* Effect.serviceOption(TurnTaintGuard),
    () => defaultTurnTaintGuard,
  );
  const sessions = yield* Effect.serviceOption(SessionStore.SessionStore);
  const privateMemory = yield* Effect.serviceOption(PrivateMemoryThreads.PrivateMemoryThreads);
  const providerSessions = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
  const isThreadRemoteProject = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (
      Option.isNone(projections) ||
      Option.isNone(serverConfig) ||
      Option.isNone(fileSystem) ||
      Option.isNone(pathService)
    ) {
      return false;
    }
    const shell = yield* projections.value.getThreadShell(threadId).pipe(Effect.option);
    if (Option.isNone(shell)) return true;
    if (shell.value === null) return false;
    if (shell.value.remoteWorkspaceBound === true) return true;
    if (isRemotePlaceholderPath(shell.value.worktreePath)) return true;
    const cwd = Option.isSome(projects)
      ? yield* projects.value.getById(shell.value.projectId, { includeDeleted: true }).pipe(
          Effect.map((project) => Option.getOrUndefined(project)?.workspaceRoot),
          Effect.option,
        )
      : Option.some<string | undefined>(undefined);
    if (Option.isNone(cwd)) return true;
    if (isRemotePlaceholderPath(cwd.value)) return true;
    const bindings = yield* loadBindings().pipe(
      Effect.provideService(ServerConfig.ServerConfig, serverConfig.value),
      Effect.provideService(FileSystem.FileSystem, fileSystem.value),
      Effect.provideService(Path.Path, pathService.value),
      Effect.option,
    );
    if (Option.isNone(bindings)) return true;
    return isRemoteProjectOrPlaceholder(
      bindings.value,
      shell.value.projectId,
      cwd.value,
      shell.value.worktreePath,
    );
  });
  // Auth runs once per request, so a response that streams on ends when the outside client's
  // session is revoked or expires. `events/stream` ends itself first with
  // `notifications/events/terminated`, which cutting the body here would lose.
  const endWithSession = (
    response: HttpServerResponse.HttpServerResponse,
    request: HttpServerRequest.HttpServerRequest,
    client: McpInvocationContext.McpClientCaller | undefined,
  ) => {
    const body = response.body;
    if (client === undefined || Option.isNone(sessions) || body._tag !== "Stream") return response;
    if (request.method === "POST" && request.headers["mcp-method"] === "events/stream")
      return response;
    const invalidated = sessions.value
      .awaitInvalidation(AuthSessionId.make(client.sessionId))
      .pipe(Effect.ignore);
    return HttpServerResponse.setBody(
      response,
      HttpBody.stream(
        Stream.interruptWhen(body.stream, invalidated),
        body.contentType,
        body.contentLength,
      ),
    );
  };
  // Every request reads it, and a remote added mid-thread shows the tools within a minute.
  const forgeOfThread = yield* Cache.make({
    capacity: 1_000,
    timeToLive: Duration.minutes(1),
    lookup: (threadId: ThreadId): Effect.Effect<boolean | undefined> =>
      Option.isNone(pullRequests) || Option.isNone(projections)
        ? Effect.undefined
        : projections.value.getThreadShell(threadId).pipe(
            Effect.flatMap((thread) =>
              thread === null
                ? Effect.undefined
                : pullRequests.value.servesProject(thread.projectId),
            ),
            Effect.orElseSucceed(() => undefined),
          ),
  });
  const authenticateRequest = Effect.fn("McpHttpServer.authenticateRequest")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const authorization = request.headers.authorization;
    const token = parseBearerToken(request) ?? "";
    const invocation =
      (yield* registry.resolve(token)) ??
      (Option.isSome(clients) && token.length > 0
        ? yield* clients.value.authenticate(request)
        : undefined);
    if (!invocation) {
      yield* Effect.logWarning("rejected MCP request with an unusable credential", {
        reason:
          authorization === undefined
            ? "missing_authorization_header"
            : authorization.split(" ", 1)[0]?.toLowerCase() !== "bearer"
              ? "unsupported_scheme"
              : token.length === 0
                ? "missing_bearer_token"
                : "unknown_or_expired_token",
      });
      return unauthorized({
        request,
        presentedToken: token.length > 0,
        offerOAuth: Option.isSome(clients) && !looksLikeProviderToken(token),
      });
    }
    const asked = withModeLimit(withSenderThread(invocation, request), request);
    if (asked === undefined) return invalidModeLimit;
    const limited = McpInvocationContext.withRuntimeModeCeiling(asked, runtimeModeCeiling);
    const thread = limited.thread;
    const projectionStore = Option.getOrUndefined(projections);
    const activeAttempt =
      thread === undefined || projectionStore === undefined
        ? Effect.undefined
        : yield* Effect.cached(
            projectionStore.getActiveTurnAuthority(thread.threadId, thread.providerInstanceId).pipe(
              Effect.provideService(PrivateMemoryThreads.PrivateThreadAudience, true),
              Effect.map((turn) => turn.attemptId),
              Effect.orElseSucceed(() => null),
            ),
          );
    const attemptId = Option.isSome(privateMemory)
      ? ((yield* activeAttempt) ?? undefined)
      : undefined;
    const { linkedEnvironments, agentFeedback, workflows } = yield* settingsFlags;
    if (limited.client?.linked === true && !linkedEnvironments) return linkedEnvironmentsOff;
    const origin = Option.getOrUndefined(Option.map(requestUrl(request), (url) => url.origin));
    const forge =
      limited.thread === undefined
        ? undefined
        : yield* Cache.get(forgeOfThread, limited.thread.threadId);
    const toolExposure = parseMcpToolExposureMode(request.headers[MCP_TOOL_EXPOSURE_HEADER]);
    // Clients with a fixed catalog need this tool when a later turn asks for output.
    const runOutputRequested =
      toolExposure === undefined || thread === undefined || Option.isNone(threads)
        ? undefined
        : threads.value.hasRunOutputRequest(thread.threadId).pipe(Effect.orElseSucceed(() => true));
    const admitted = {
      ...limited,
      ...(thread === undefined || attemptId === undefined
        ? {}
        : { thread: { ...thread, attemptId } }),
    };
    const memoryToolVisible =
      thread === undefined ||
      admitted.client !== undefined ||
      Option.isNone(privateMemory) ||
      Option.isNone(providerSessions) ||
      projectionStore === undefined
        ? undefined
        : Effect.fn("McpHttpServer.memoryToolVisible")((name: string) =>
            MemoryHandlers.authorize(admitted, name !== "memory_search").pipe(
              Effect.provideService(PrivateMemoryThreads.PrivateMemoryThreads, privateMemory.value),
              Effect.provideService(
                McpProviderSessions.McpProviderSessions,
                providerSessions.value,
              ),
              Effect.provideService(ProjectionStore.ProjectionStoreV2, projectionStore),
              Effect.isSuccess,
            ),
          );
    return {
      ...admitted,
      ...(memoryToolVisible === undefined ? {} : { memoryToolVisible }),
      linkedEnvironments: admitted.thread?.remoteWorkspace === true ? false : linkedEnvironments,
      agentFeedback,
      workflows,
      origin,
      ...(forge === undefined ? {} : { forge }),
      ...(runOutputRequested === undefined ? {} : { runOutputRequested }),
      ...(toolExposure === undefined ? {} : { toolExposure }),
    };
  });
  const allowedTransportHosts = new Set<string>();
  if (Option.isSome(serverConfig)) {
    const configuredHost = serverConfig.value.host?.trim().toLowerCase();
    if (configuredHost && configuredHost.length > 0) {
      allowedTransportHosts.add(configuredHost);
    }
  }
  const directEndpoints = yield* Effect.serviceOption(DirectEndpoints);
  const tailscaleServeEnabled =
    Option.isSome(serverConfig) && serverConfig.value.tailscaleServeEnabled === true;
  let tailscaleResolveFailedUntilMs = 0;
  let tailscaleResolveInFlight:
    | Effect.Effect<
        ReadonlyArray<{ readonly kind: "lan" | "tailnet"; readonly httpBaseUrl: string }>
      >
    | undefined;
  const TAILSCALE_RESOLVE_COOLDOWN_MS = 15_000;

  // Untraced: a span here would wrap the tool call; the HTTP server span already covers it.
  return Effect.fnUntraced(function* (httpEffect) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    let requestAllowedHosts: ReadonlySet<string> | undefined =
      allowedTransportHosts.size > 0 ? allowedTransportHosts : undefined;
    if (tailscaleServeEnabled && Option.isSome(directEndpoints)) {
      let available = yield* directEndpoints.value
        .resolveAvailable()
        .pipe(Effect.orElseSucceed(() => []));
      const hasTailnet = available.some((endpoint) => endpoint.kind === "tailnet");
      const parsedRequestHost =
        request.headers.host !== undefined
          ? parseValidatedHostHeader(request.headers.host)
          : undefined;
      // Cold-start on-demand resolution: if Serve is enabled and a loopback request arrives
      // with a `.ts.net` Host before any WS client has warmed DirectEndpoints.resolve(),
      // resolve once (single-flight + failure cooldown) and match only the exact local host.
      const nowMs = yield* Clock.currentTimeMillis;
      if (
        !hasTailnet &&
        parsedRequestHost !== undefined &&
        parsedRequestHost.hostname.endsWith(".ts.net") &&
        isDirectLoopbackTransport(request) &&
        nowMs >= tailscaleResolveFailedUntilMs
      ) {
        if (tailscaleResolveInFlight === undefined) {
          const resolveOnce = directEndpoints.value.resolve().pipe(
            Effect.orElseSucceed(() => []),
            Effect.tap((resolved) =>
              Clock.currentTimeMillis.pipe(
                Effect.map((doneMs) => {
                  if (!resolved.some((endpoint) => endpoint.kind === "tailnet")) {
                    tailscaleResolveFailedUntilMs = doneMs + TAILSCALE_RESOLVE_COOLDOWN_MS;
                  }
                  tailscaleResolveInFlight = undefined;
                }),
              ),
            ),
          );
          tailscaleResolveInFlight = yield* Effect.cached(resolveOnce);
        }
        available = yield* tailscaleResolveInFlight;
      }
      let dynamicHosts: Set<string> | undefined;
      for (const endpoint of available) {
        if (endpoint.kind !== "tailnet") continue;
        const parsedUrl = URL.parse(endpoint.httpBaseUrl);
        if (parsedUrl !== null && parsedUrl.hostname.length > 0) {
          dynamicHosts ??= new Set(allowedTransportHosts);
          dynamicHosts.add(parsedUrl.hostname.toLowerCase());
        }
      }
      if (dynamicHosts !== undefined) {
        requestAllowedHosts = dynamicHosts;
      }
    }
    const guardRejection = validateMcpHttpTransportGuards(
      request,
      requestAllowedHosts !== undefined ? { allowedHosts: requestAllowedHosts } : undefined,
    );
    if (guardRejection !== undefined) return guardRejection;
    const admitted = yield* authenticateRequest(request);
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    if (
      request.method === "POST" &&
      (request.headers["mcp-method"] !== undefined || request.headers["mcp-name"] !== undefined)
    ) {
      const message = yield* request.text.pipe(
        Effect.flatMap((text) =>
          Effect.try({ try: () => parseWorkspaceJson(text), catch: unavailable }),
        ),
        Effect.orElseSucceed(() => undefined),
      );
      const mismatch = validateMcpRoutingHeaders(message, request.headers);
      if (mismatch !== undefined) return mismatch;
    }
    const remoteThread =
      admitted.thread !== undefined &&
      (admitted.thread.remoteWorkspace === true ||
        (registry.remoteRoutes instanceof RemoteRoutes &&
          registry.remoteRoutes.isKnownRemote(admitted.thread.threadId)) ||
        (yield* isThreadRemoteProject(admitted.thread.threadId)));
    if (remoteThread) {
      const remote =
        registry.remoteRoutes instanceof RemoteRoutes
          ? registry.remoteRoutes.get(admitted.thread!.threadId)
          : undefined;
      if (!remote || admitted.thread?.remoteWorkspace !== true) {
        return HttpServerResponse.empty({ status: 403, headers: { "cache-control": "no-store" } });
      }
      if (request.method !== "POST") {
        return HttpServerResponse.empty({
          status: 405,
          headers: { allow: "POST", "cache-control": "no-store" },
        });
      }
      const remoteContentType = request.headers["content-type"]
        ?.split(";", 1)[0]
        ?.trim()
        .toLowerCase();
      if (remoteContentType !== "application/json") {
        return HttpServerResponse.jsonUnsafe(
          {
            error: "unsupported_media_type",
            message: "Remote MCP requests require Content-Type: application/json.",
          },
          { status: 415, headers: { "cache-control": "no-store" } },
        );
      }
      const rawRemoteProtocolVersion = request.headers["mcp-protocol-version"];
      if (rawRemoteProtocolVersion !== undefined) {
        const remoteProtocolVersion = rawRemoteProtocolVersion.trim();
        if (
          remoteProtocolVersion.length === 0 ||
          (remoteProtocolVersion !== "2025-03-26" &&
            !mcpProtocols.some((protocol) => protocol.protocolVersion === remoteProtocolVersion))
        ) {
          return HttpServerResponse.jsonUnsafe(
            {
              error: "unsupported_protocol_version",
              message: `Unsupported MCP protocol version: ${remoteProtocolVersion || "(empty)"}`,
            },
            { status: 400, headers: { "cache-control": "no-store" } },
          );
        }
      }
      const rawBody = yield* request.text.pipe(Effect.option);
      const parsed = Option.isSome(rawBody)
        ? yield* Effect.try({
            try: () => parseWorkspaceJson(rawBody.value),
            catch: unavailable,
          }).pipe(Effect.option)
        : Option.none();
      if (Option.isNone(parsed)) {
        return HttpServerResponse.jsonUnsafe(
          { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON." } },
          { status: 400, headers: { "cache-control": "no-store" } },
        );
      }
      const message = parsed.value;
      if (
        !Predicate.isObject(message) ||
        Array.isArray(message) ||
        message.jsonrpc !== "2.0" ||
        typeof message.method !== "string" ||
        message.method.length === 0 ||
        (message.params !== undefined &&
          (!Predicate.isObject(message.params) || Array.isArray(message.params)))
      ) {
        return HttpServerResponse.jsonUnsafe(
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Invalid JSON-RPC request." },
          },
          { status: 400, headers: { "cache-control": "no-store" } },
        );
      }
      const isNotificationMethod = message.method.startsWith("notifications/");
      if (!Object.hasOwn(message, "id")) {
        return isNotificationMethod
          ? HttpServerResponse.empty({ status: 202, headers: { "cache-control": "no-store" } })
          : HttpServerResponse.jsonUnsafe(
              {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32600, message: "Missing JSON-RPC request id." },
              },
              { status: 400, headers: { "cache-control": "no-store" } },
            );
      }
      const id = message.id;
      if (
        isNotificationMethod ||
        (typeof id !== "string" && (typeof id !== "number" || !Number.isFinite(id)))
      ) {
        return HttpServerResponse.jsonUnsafe(
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Invalid JSON-RPC request." },
          },
          { status: 400, headers: { "cache-control": "no-store" } },
        );
      }
      const mcpServer = serverRef.current;
      if (message.method === "tools/call") {
        const callParams =
          Predicate.isObject(message.params) && !Array.isArray(message.params)
            ? (message.params as Record<string, unknown>)
            : undefined;
        const callName = typeof callParams?.name === "string" ? callParams.name : undefined;
        if (
          callName !== undefined &&
          REMOTE_ORCHESTRATION_TOOL_SET.has(callName) &&
          mcpServer !== undefined
        ) {
          const rawArgs = callParams?.arguments;
          if (rawArgs !== undefined && (!Predicate.isObject(rawArgs) || Array.isArray(rawArgs))) {
            return HttpServerResponse.jsonUnsafe(
              {
                jsonrpc: "2.0",
                id,
                error: { code: -32602, message: "Tool arguments must be a JSON object." },
              },
              { headers: { "cache-control": "no-store" } },
            );
          }
          const statelessClient = McpSchema.McpServerClient.of({
            clientId: 0,
            clientCapabilities: {},
            clientInfo: enabledWhenFallbackClient.clientInfo,
            protocolVersion: enabledWhenFallbackClient.protocolVersion,
            initializePayload: enabledWhenFallbackClient,
            getClient: Effect.die("Stateless MCP requests do not expose a client RPC handle."),
          });
          const outcome = yield* mcpServer
            .callTool({
              name: callName,
              arguments: withoutUndeclaredToolSummary(
                (rawArgs as Record<string, unknown> | undefined) ?? {},
                mcpServer.tools.find((candidate) => candidate.tool.name === callName)?.tool
                  .inputSchema,
              ),
            })
            .pipe(
              Effect.provideService(McpSchema.McpServerClient, statelessClient),
              Effect.provideService(McpInvocationContext.McpInvocationContext, admitted),
              Effect.provideService(PrivateMemoryThreads.PrivateThreadAudience, false),
              Effect.provideService(Toolkit.RecordToolArguments, false),
              Effect.result,
            );
          if (outcome._tag === "Success") {
            const callResult = outcome.success;
            return HttpServerResponse.jsonUnsafe(
              {
                jsonrpc: "2.0",
                id,
                result: {
                  content: callResult.content,
                  ...(callResult.isError === undefined ? {} : { isError: callResult.isError }),
                  ...(callResult.structuredContent === undefined
                    ? {}
                    : { structuredContent: callResult.structuredContent }),
                },
              },
              { headers: { "cache-control": "no-store" } },
            );
          }
          const failure = outcome.failure;
          const code = isMcpInvalidParams(failure)
            ? -32602
            : isMcpInternalError(failure)
              ? -32603
              : -32000;
          return HttpServerResponse.jsonUnsafe(
            {
              jsonrpc: "2.0",
              id,
              error: {
                code,
                message:
                  failure instanceof Error
                    ? failure.message
                    : "Remote orchestration tool call failed.",
              },
            },
            { headers: { "cache-control": "no-store" } },
          );
        }
        if (
          callName !== undefined &&
          isRemoteWriteTool(callName) &&
          registry.remoteRoutes instanceof RemoteRoutes &&
          registry.remoteRoutes.isWriteHandedOff(admitted.thread!.threadId)
        ) {
          return HttpServerResponse.jsonUnsafe(
            {
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: "Remote workspace write access is currently handed off to a delegated child task; wait for the child to finish before editing or running commands.",
                  },
                ],
              },
            },
            { headers: { "cache-control": "no-store" } },
          );
        }
      }
      // Capture the originating turn key and pin the per-turn nonce before awaiting the remote call
      // so a late response cannot be attributed to a subsequent turn or lose its pinned nonce.
      const preCallParams =
        message.method === "tools/call" &&
        Predicate.isObject(message.params) &&
        !Array.isArray(message.params)
          ? (message.params as Record<string, unknown>)
          : undefined;
      const calledToolName =
        typeof preCallParams?.name === "string" ? preCallParams.name : undefined;
      const preCallAttribution =
        calledToolName !== undefined && admitted.thread !== undefined
          ? Option.isSome(threads)
            ? yield* threads.value
                .getThreadRecords(admitted.thread.threadId, ["runs"], {
                  runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
                  messageRoles: [],
                  turnItemTypes: [],
                })
                .pipe(
                  Effect.flatMap((records) =>
                    resolveTurnAttributionEffect(
                      threads.value,
                      admitted.thread!.threadId,
                      ThreadManagementService.latestActiveRun(records),
                      records.runs,
                    ),
                  ),
                  Effect.orElseSucceed(() => ({ ok: false, reason: "lookup_failed" }) as const),
                )
            : ({ ok: false, reason: "lookup_failed" } as const)
          : undefined;
      const preCallTurnKey =
        preCallAttribution?.ok === true ? preCallAttribution.turnKey : undefined;
      const remoteOutcome = yield* Effect.acquireUseRelease(
        Effect.sync(() =>
          calledToolName !== undefined &&
          admitted.thread !== undefined &&
          preCallTurnKey !== undefined
            ? turnTaintGuard.acquireTurnNonce(admitted.thread.threadId, preCallTurnKey)
            : undefined,
        ),
        (pinnedNonce) =>
          Effect.gen(function* () {
            if (pinnedNonce !== undefined && !pinnedNonce.ok) {
              return {
                _tag: "blocked" as const,
                response: HttpServerResponse.jsonUnsafe(
                  {
                    jsonrpc: "2.0",
                    id,
                    error: {
                      code: -32000,
                      message:
                        "Remote workspace output blocked: turn taint guard capacity exhausted.",
                    },
                  },
                  { headers: { "cache-control": "no-store" } },
                ),
              };
            }
            const result = yield* Effect.tryPromise({
              try: () =>
                pinnedNonce?.ok === true
                  ? runWithTurnNonce(pinnedNonce.nonce, () => remote.handle(message))
                  : remote.handle(message),
              catch: unavailable,
            }).pipe(Effect.option);
            if (
              calledToolName !== undefined &&
              Option.isSome(result) &&
              admitted.thread !== undefined
            ) {
              const resultRecord =
                Predicate.isObject(result.value) && !Array.isArray(result.value)
                  ? (result.value as Record<string, unknown>)
                  : undefined;
              const resultIsError =
                resultRecord !== undefined &&
                isMcpResultErrorEnvelope(resultRecord, calledToolName);
              if (isUntrustedRemoteContentTool(calledToolName) || resultIsError) {
                if (preCallAttribution === undefined || !preCallAttribution.ok) {
                  turnTaintGuard.markThreadConservativelyTainted(
                    admitted.thread.threadId,
                    calledToolName,
                  );
                  return {
                    _tag: "blocked" as const,
                    response: HttpServerResponse.jsonUnsafe(
                      {
                        jsonrpc: "2.0",
                        id,
                        error: {
                          code: -32000,
                          message:
                            "Remote workspace output blocked: unable to attribute active turn for taint tracking.",
                        },
                      },
                      { headers: { "cache-control": "no-store" } },
                    ),
                  };
                }
                const recorded = turnTaintGuard.recordRemoteToolRead(
                  admitted.thread.threadId,
                  preCallTurnKey,
                  calledToolName,
                  { forceTaint: resultIsError },
                );
                if (!recorded.ok) {
                  return {
                    _tag: "blocked" as const,
                    response: HttpServerResponse.jsonUnsafe(
                      {
                        jsonrpc: "2.0",
                        id,
                        error: {
                          code: -32000,
                          message:
                            "Remote workspace output blocked: turn taint guard capacity exhausted.",
                        },
                      },
                      { headers: { "cache-control": "no-store" } },
                    ),
                  };
                }
              }
            }
            return { _tag: "result" as const, result };
          }),
        (pinnedNonce) =>
          Effect.sync(() => {
            if (pinnedNonce?.ok === true) {
              pinnedNonce.release();
            }
          }),
      );
      if (remoteOutcome._tag === "blocked") {
        return remoteOutcome.response;
      }
      const result = remoteOutcome.result;
      if (message.method === "tools/list" && Option.isSome(result) && mcpServer !== undefined) {
        const remotePayload =
          Predicate.isObject(result.value) && !Array.isArray(result.value)
            ? (result.value as Record<string, unknown>)
            : {};
        const remoteTools = Array.isArray(remotePayload.tools) ? remotePayload.tools : [];
        const existingNames = new Set(
          remoteTools
            .map((tool) =>
              Predicate.isObject(tool) && !Array.isArray(tool) && typeof tool.name === "string"
                ? tool.name
                : undefined,
            )
            .filter((name): name is string => name !== undefined),
        );
        const orchestrationTools = yield* Effect.sync(() =>
          mcpServer.tools
            .filter(
              ({ tool, annotations }) =>
                REMOTE_ORCHESTRATION_TOOL_SET.has(tool.name) &&
                !existingNames.has(tool.name) &&
                isToolRegistrationEnabled(annotations, enabledWhenFallbackClient),
            )
            .map(({ tool }) => ({
              name: tool.name,
              ...(tool.description === undefined ? {} : { description: tool.description }),
              inputSchema: canonicalizeJsonSchema(tool.inputSchema),
              ...(tool.outputSchema === undefined
                ? {}
                : { outputSchema: canonicalizeJsonSchema(tool.outputSchema) }),
              ...(tool.annotations === undefined ? {} : { annotations: tool.annotations }),
            })),
        ).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, admitted),
          Effect.provideService(PrivateMemoryThreads.PrivateThreadAudience, false),
        );
        const toolNameOf = (tool: unknown): string =>
          Predicate.isObject(tool) && !Array.isArray(tool) && typeof tool.name === "string"
            ? tool.name
            : "";
        const canonicalRemoteTools = remoteTools.map((tool) =>
          Predicate.isObject(tool) && !Array.isArray(tool)
            ? {
                ...tool,
                ...("inputSchema" in tool
                  ? { inputSchema: canonicalizeJsonSchema(tool.inputSchema) }
                  : {}),
                ...("outputSchema" in tool
                  ? { outputSchema: canonicalizeJsonSchema(tool.outputSchema) }
                  : {}),
              }
            : tool,
        );
        const mergedTools = [...canonicalRemoteTools, ...orchestrationTools].toSorted((a, b) =>
          compareStableKey(toolNameOf(a), toolNameOf(b)),
        );
        return HttpServerResponse.jsonUnsafe(
          {
            jsonrpc: "2.0",
            id,
            result: { ...remotePayload, tools: mergedTools },
          },
          { headers: { "cache-control": "no-store" } },
        );
      }
      return HttpServerResponse.jsonUnsafe(
        Option.isSome(result)
          ? { jsonrpc: "2.0", id, result: result.value }
          : {
              jsonrpc: "2.0",
              id,
              error: { code: -32000, message: "Remote workspace request denied or unavailable." },
            },
        { headers: { "cache-control": "no-store" } },
      );
    }
    if (yield* isUndefinedNotification(request)) return HttpServerResponse.empty({ status: 202 });
    // OAuth 2.1 step-up challenge when a non-linked read-only OAuth client invokes a mutating
    // tool that would actually be callable by this OAuth client if upgraded to write scope.
    if (
      admitted.client !== undefined &&
      admitted.client.linked !== true &&
      admitted.client.access === "read-only" &&
      request.method === "POST" &&
      serverRef.current !== undefined
    ) {
      const jsonBody = yield* Effect.orElseSucceed(request.json, () => undefined);
      if (
        Predicate.isObject(jsonBody) &&
        !Array.isArray(jsonBody) &&
        jsonBody.method === "tools/call" &&
        Predicate.isObject(jsonBody.params) &&
        !Array.isArray(jsonBody.params) &&
        typeof (jsonBody.params as Record<string, unknown>).name === "string"
      ) {
        const toolParams = jsonBody.params as Record<string, unknown>;
        const requestedTool = toolParams.name as string;
        const toolArgs =
          Predicate.isObject(toolParams.arguments) && !Array.isArray(toolParams.arguments)
            ? (toolParams.arguments as Record<string, unknown>)
            : undefined;
        const isReadOnlyInvocation =
          requestedTool === "thread_read" ||
          (requestedTool === "workflow" &&
            (toolArgs?.action === "list" ||
              toolArgs?.action === "read" ||
              toolArgs?.action === "questions" ||
              toolArgs?.action === "store")) ||
          (requestedTool === "queue" &&
            (toolArgs?.action === "list" || toolArgs?.action === "read")) ||
          (requestedTool === "thread_transfer" && toolArgs?.action === "status") ||
          (requestedTool === "thread_configure" && toolArgs?.modelSelection === undefined) ||
          (requestedTool === "pending_request" && toolArgs?.action !== "respond");
        const registered = serverRef.current.tools.find(
          (entry) => entry.tool.name === requestedTool,
        );
        if (
          registered !== undefined &&
          !isReadOnlyInvocation &&
          !isMemoryTool(requestedTool) &&
          registered.tool.annotations?.readOnlyHint !== true
        ) {
          const upgradedScope: McpInvocationContext.McpInvocationScope = {
            ...admitted,
            client: { ...admitted.client, access: "full-access" },
          };
          const callableWithWriteScope = yield* Effect.sync(() =>
            isToolRegistrationEnabled(registered.annotations, enabledWhenFallbackClient),
          ).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, upgradedScope),
            Effect.provideService(PrivateMemoryThreads.PrivateThreadAudience, false),
          );
          if (callableWithWriteScope) {
            return insufficientScopeResponse({
              request,
              requiredScopes: [AuthOrchestrationOperateScope],
              description:
                "This tool changes the environment and requires orchestration:operate scope.",
            });
          }
        }
      }
    }
    const linkExpiresAt = admitted.client?.linkExpiresAt;
    return yield* httpEffect.pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, admitted),
      Effect.provideService(PrivateMemoryThreads.PrivateThreadAudience, false),
      Effect.provideService(Toolkit.RecordToolArguments, false),
      Effect.map(normalizeMcpHttpResponse),
      Effect.map((response) => endWithSession(response, request, admitted.client)),
      Effect.map((response) =>
        linkExpiresAt === undefined
          ? response
          : HttpServerResponse.setHeader(
              response,
              McpInvocationContext.LINK_EXPIRES_AT_HEADER,
              DateTime.formatIso(linkExpiresAt),
            ),
      ),
    );
  }) satisfies McpAuthMiddleware;
});

const makeMcpAuthMiddlewareLayer = (serverRef: McpServerRef) =>
  HttpRouter.middleware<{
    provides: McpInvocationContext.McpInvocationContext;
  }>()(makeMcpAuthMiddleware(serverRef)).layer;

/** Claude Code spills oversized results to files, losing locators; bound both text and its preferred structuredContent. */
export const MAX_SNAPSHOT_TEXT_BYTES = 20_000;
const MAX_SNAPSHOT_VISIBLE_TEXT_CHARS = 8_000;
// Page text and the ARIA tree both shrink to this before either drops below it.
const SNAPSHOT_TEXT_FLOOR_CHARS = 2_000;
const MAX_SNAPSHOT_LOG_ENTRIES = 40;
const MAX_SNAPSHOT_LOG_TEXT_CHARS = 500;
const MAX_SNAPSHOT_IDENTIFIER_CHARS = 2_048;

const encodeJsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const utf8Length = (text: string) => Buffer.byteLength(text, "utf8");
const cutText = (text: string, max: number) => {
  if (text.length <= max) return text;
  // Half an emoji serializes to a lone surrogate escape, which provider JSON parsers reject.
  const last = text.charCodeAt(max - 1);
  return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)}…`;
};

const cutEntryStrings = <A>(entry: A): A =>
  typeof entry === "object" && entry !== null
    ? (Object.fromEntries(
        Object.entries(entry).map(([key, value]) => [
          key,
          typeof value === "string" ? cutText(value, MAX_SNAPSHOT_LOG_TEXT_CHARS) : value,
        ]),
      ) as A)
    : entry;

const hasLongString = (entry: unknown, max: number) =>
  typeof entry === "object" &&
  entry !== null &&
  Object.values(entry).some((value) => typeof value === "string" && value.length > max);

type SnapshotMetadata = {
  readonly url: string;
  readonly title: string;
  readonly visibleText: string;
  readonly consoleEntries: ReadonlyArray<unknown>;
  readonly networkEntries: ReadonlyArray<unknown>;
  readonly actionTimeline: ReadonlyArray<unknown>;
  readonly [key: string]: unknown;
};

const halveToFloor = (chars: number) =>
  chars > SNAPSHOT_TEXT_FLOOR_CHARS
    ? Math.max(SNAPSHOT_TEXT_FLOOR_CHARS, Math.floor(chars / 2))
    : Math.floor(chars / 2);

const boundSnapshotMetadata = (metadata: SnapshotMetadata) => {
  const omitted: Array<string> = [];
  const { accessibilityTree, ...withoutTree } = metadata;
  const ariaTree = typeof accessibilityTree === "string" ? accessibilityTree : undefined;
  if (accessibilityTree !== undefined && ariaTree === undefined) {
    omitted.push("accessibilityTree (use preview_evaluate)");
  }
  const tail = <A>(entries: ReadonlyArray<A>, label: string) => {
    if (entries.length > MAX_SNAPSHOT_LOG_ENTRIES) {
      omitted.push(`${entries.length - MAX_SNAPSHOT_LOG_ENTRIES} older ${label}`);
    }
    const kept = entries.slice(-MAX_SNAPSHOT_LOG_ENTRIES);
    if (kept.some((entry) => hasLongString(entry, MAX_SNAPSHOT_LOG_TEXT_CHARS))) {
      omitted.push(`${label} text after ${MAX_SNAPSHOT_LOG_TEXT_CHARS} characters`);
    }
    return kept.map(cutEntryStrings);
  };
  if (
    metadata.url.length > MAX_SNAPSHOT_IDENTIFIER_CHARS ||
    metadata.title.length > MAX_SNAPSHOT_IDENTIFIER_CHARS
  ) {
    omitted.push(`url or title after ${MAX_SNAPSHOT_IDENTIFIER_CHARS} characters`);
  }
  const bounded = {
    ...withoutTree,
    url: cutText(metadata.url, MAX_SNAPSHOT_IDENTIFIER_CHARS),
    title: cutText(metadata.title, MAX_SNAPSHOT_IDENTIFIER_CHARS),
    consoleEntries: tail(metadata.consoleEntries, "console entries"),
    networkEntries: tail(metadata.networkEntries, "network entries"),
    actionTimeline: tail(metadata.actionTimeline, "action timeline entries"),
  };

  // Per-field character caps can still exceed the total byte ceiling.
  const shedOrder = ["actionTimeline", "networkEntries", "consoleEntries"] as const;
  const lists: Record<(typeof shedOrder)[number], ReadonlyArray<unknown>> = {
    consoleEntries: bounded.consoleEntries,
    networkEntries: bounded.networkEntries,
    actionTimeline: bounded.actionTimeline,
  };
  const dropped: Record<(typeof shedOrder)[number], number> = {
    consoleEntries: 0,
    networkEntries: 0,
    actionTimeline: 0,
  };
  let visibleTextChars = Math.min(metadata.visibleText.length, MAX_SNAPSHOT_VISIBLE_TEXT_CHARS);
  let ariaTreeChars = Math.min(ariaTree?.length ?? 0, 20_000);
  const value = () => ({
    ...bounded,
    ...(ariaTree === undefined ? {} : { accessibilityTree: cutText(ariaTree, ariaTreeChars) }),
    visibleText: cutText(metadata.visibleText, visibleTextChars),
    ...lists,
  });
  let text = encodeJsonText(value());
  while (utf8Length(text) > MAX_SNAPSHOT_TEXT_BYTES) {
    // Logs shed first, oldest first. Below the floors, the locator-bearing tree goes last.
    const key =
      shedOrder.find((candidate) => lists[candidate].length > 0) ??
      (visibleTextChars > SNAPSHOT_TEXT_FLOOR_CHARS
        ? "visibleText"
        : ariaTreeChars > SNAPSHOT_TEXT_FLOOR_CHARS
          ? "accessibilityTree"
          : visibleTextChars > 0
            ? "visibleText"
            : ariaTreeChars > 0
              ? "accessibilityTree"
              : undefined);
    if (key === undefined) break;
    if (key === "visibleText") {
      visibleTextChars = halveToFloor(visibleTextChars);
    } else if (key === "accessibilityTree") {
      ariaTreeChars = halveToFloor(ariaTreeChars);
    } else {
      const keep = Math.floor(lists[key].length / 2);
      dropped[key] += lists[key].length - keep;
      lists[key] = keep === 0 ? [] : lists[key].slice(-keep);
    }
    text = encodeJsonText(value());
  }
  if (visibleTextChars < metadata.visibleText.length) {
    omitted.push(
      `visibleText after ${visibleTextChars} characters (use preview_evaluate for more)`,
    );
  }
  if (ariaTree !== undefined && ariaTreeChars < ariaTree.length) {
    omitted.push(`accessibilityTree after ${ariaTreeChars} characters`);
  }
  for (const key of shedOrder) {
    if (dropped[key] > 0) {
      omitted.push(`${dropped[key]} of ${bounded[key].length} ${key}`);
    }
  }
  return { value: value(), text, omitted };
};

export class PreviewScreenshotSaveError extends Schema.TaggedError<PreviewScreenshotSaveError>()(
  "PreviewScreenshotSaveError",
  { screenshotPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not save preview screenshot to ${this.screenshotPath}.`;
  }
}

const MAX_SCREENSHOT_SITE_SLUG_LENGTH = 40;

const screenshotSiteSlug = (rawUrl: string): string => {
  try {
    const slug = new URL(rawUrl).hostname
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, MAX_SCREENSHOT_SITE_SLUG_LENGTH)
      .replace(/-+$/g, "");
    return slug || "site";
  } catch {
    return "site";
  }
};

const saveScreenshot = Effect.fn("McpHttpServer.saveScreenshot")(function* (
  pageUrl: string,
  data: Uint8Array,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const millis = yield* Clock.currentTimeMillis;
  const random = yield* SecureRandom.SecureRandom;
  const unique = (yield* random.uuidV4()).slice(0, 8);
  const fileName = `browser-screenshot-${screenshotSiteSlug(pageUrl)}-${millis.toString(36)}-${unique}.png`;
  const screenshotPath = path.join(config.browserArtifactsDir, fileName);
  yield* fileSystem.makeDirectory(config.browserArtifactsDir, { recursive: true }).pipe(
    Effect.andThen(fileSystem.writeFile(screenshotPath, data)),
    Effect.mapError((cause) => new PreviewScreenshotSaveError({ screenshotPath, cause })),
  );
  return screenshotPath;
});

const MAX_NAMED_ARGUMENTS = 5;
const MAX_ARGUMENT_NAME_CHARS = 64;

const unknownArgumentsMessage = (unknown: ReadonlyArray<string>, acceptedText: string) => {
  const named = unknown
    .slice(0, MAX_NAMED_ARGUMENTS)
    .map((key) => JSON.stringify(cutText(key, MAX_ARGUMENT_NAME_CHARS)));
  const more = unknown.length > named.length ? ` and ${unknown.length - named.length} more` : "";
  return `Unknown argument${unknown.length === 1 ? "" : "s"} ${named.join(", ")}${more}. Accepted arguments: ${acceptedText}.`;
};

const decodeJsonText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/**
 * Rejects top-level arguments absent from the full tool schema, naming them, and the same inside
 * `delegate_task`'s `target`, where a dropped key runs the task on another model. Other nested objects stay
 * lenient: the advertised schema merges tagged unions, so strict decoding would reject keys agents were shown.
 */
const advertisedArgumentsOnly = (tool: Tool.Any) => {
  const { properties } = advertisedJsonSchema(tool, { linkedPeer: true });
  const accepted = new Set(Predicate.isObject(properties) ? Object.keys(properties) : []);
  const acceptedText = [...accepted].join(", ") || "none";
  const targetSchema =
    tool.name === "delegate_task" && Predicate.isObject(properties) ? properties.target : undefined;
  const acceptedTarget =
    Predicate.isObject(targetSchema) && Predicate.isObject(targetSchema.properties)
      ? new Set(Object.keys(targetSchema.properties).map((key) => `target.${key}`))
      : undefined;
  return Schema.Record(Schema.String, Schema.Unknown).check(
    Schema.makeFilter((input) => {
      const unknown = Object.keys(input).filter((key) => !accepted.has(key));
      if (unknown.length > 0) return unknownArgumentsMessage(unknown, acceptedText);
      if (acceptedTarget === undefined) return undefined;
      const target =
        typeof input.target === "string"
          ? Option.getOrUndefined(decodeJsonText(input.target))
          : input.target;
      if (!Predicate.isObject(target)) return undefined;
      const unknownTarget = Object.keys(target)
        .map((key) => `target.${key}`)
        .filter((key) => !acceptedTarget.has(key));
      return unknownTarget.length === 0
        ? undefined
        : unknownArgumentsMessage(unknownTarget, [...acceptedTarget].join(", "));
    }),
  );
};

/** Decode with the advertised JSON codec, which permits null for optional fields that the raw schema rejects. */
const decodeAsAdvertised = <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.Toolkit<Tools>,
): Toolkit.Toolkit<Tools> =>
  Toolkit.make(
    ...Object.values(toolkit.tools)
      .toSorted((a, b) => compareStableKey(a.name, b.name))
      .map((tool) =>
        tool.setParameters(
          advertisedArgumentsOnly(tool).pipe(
            Schema.decodeTo(Schema.toCodecJson(tool.parametersSchema)),
          ),
        ),
      ),
  ) as unknown as Toolkit.Toolkit<Tools>;

const parameterValidationMessage = (error: unknown) =>
  AiError.isAiError(error) && error.reason._tag === "ToolParameterValidationError"
    ? error.reason.message
    : undefined;

const isPreviewAutomationError = Schema.is(PreviewAutomationError);
const isPreviewScreenshotSaveError = Schema.is(PreviewScreenshotSaveError);

const previewSnapshotFailure = Effect.fn("previewSnapshotFailure")(function <E>(
  cause: Cause.Cause<E>,
) {
  if (Cause.hasInterrupts(cause) || cause.reasons.some(Cause.isDieReason)) {
    return Effect.failCause(cause).pipe(Effect.orDie);
  }
  const failures = cause.reasons.filter(Cause.isFailReason);
  const firstFailure = failures[0]?.error;
  const errorTag =
    typeof firstFailure === "object" &&
    firstFailure !== null &&
    "_tag" in firstFailure &&
    typeof firstFailure._tag === "string"
      ? firstFailure._tag
      : "PreviewSnapshotError";
  // Preview errors contain server-authored recovery guidance, never page output.
  const message =
    isPreviewAutomationError(firstFailure) ||
    isPreviewScreenshotSaveError(firstFailure) ||
    isOrchestratorMcpFailure(firstFailure)
      ? firstFailure.message
      : parameterValidationMessage(firstFailure);
  const result = new McpSchema.CallToolResult({
    isError: true,
    structuredContent: {
      error: {
        _tag: errorTag,
        operation: "snapshot",
        failureCount: failures.length,
        ...(message === undefined ? {} : { message }),
      },
    },
    // Some clients show only the text content and others only structuredContent, so both carry it.
    content: [{ type: "text", text: `Preview snapshot failed: ${message ?? `${errorTag}.`}` }],
  });
  return Effect.logWarning("preview snapshot failed", {
    operation: "snapshot",
    errorTag,
    failureCount: failures.length,
  }).pipe(Effect.as(result));
});

const registerPreviewSnapshot = Effect.fn("McpHttpServer.registerPreviewSnapshot")(function* () {
  const server = yield* McpServer.McpServer;
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const saveServices = yield* Effect.context<
    ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
  >();
  const built = yield* decodeAsAdvertised(PreviewSnapshotToolkit);
  const tool = PreviewSnapshotTool;
  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: tool.name,
      description: Tool.getDescription(tool),
      inputSchema: advertisedJsonSchema(tool),
      annotations: {
        ...Context.getOption(tool.annotations, Tool.Title).pipe(
          Option.map((title) => ({ title })),
          Option.getOrUndefined,
        ),
        readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
        destructiveHint: Context.get(tool.annotations, Tool.Destructive),
        idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
        openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
      },
    }),
    annotations: tool.annotations,
    handle: (payload) =>
      Effect.withFiber((fiber) => {
        const invocation = Context.getUnsafe(
          fiber.context,
          McpInvocationContext.McpInvocationContext,
        );
        return built.handle("preview_snapshot", payload).pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.provideService(PreviewAutomationBroker.PreviewAutomationBroker, broker),
          Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.flatMap(({ encodedResult }) =>
            Effect.gen(function* () {
              const snapshot = encodedResult as SnapshotMetadata & {
                readonly url: string;
                readonly screenshot: {
                  readonly mimeType?: "image/png";
                  readonly data?: string;
                  readonly width: number;
                  readonly height: number;
                };
                readonly fullScreenshot?: { readonly data: string };
              };
              const { screenshot, fullScreenshot, ...page } = snapshot;
              const includeImage = payload?.includeImage === true;
              const needsPixels = payload?.save === true || includeImage;
              if (needsPixels && (screenshot.mimeType !== "image/png" || !screenshot.data)) {
                return yield* new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: "Preview snapshot did not contain requested PNG pixels.",
                });
              }
              const png =
                needsPixels && screenshot.data
                  ? new Uint8Array(Buffer.from(screenshot.data, "base64"))
                  : undefined;
              const screenshotPath =
                payload?.save === true && png
                  ? yield* saveScreenshot(
                      snapshot.url,
                      fullScreenshot
                        ? new Uint8Array(Buffer.from(fullScreenshot.data, "base64"))
                        : png,
                    )
                  : undefined;
              // Providers replay images on later requests, and some reject them; include images only when requested.
              if (screenshotPath !== undefined && !includeImage) {
                const saved = {
                  url: cutText(snapshot.url, MAX_SNAPSHOT_IDENTIFIER_CHARS),
                  screenshotPath,
                };
                return new McpSchema.CallToolResult({
                  isError: false,
                  structuredContent: saved,
                  content: [{ type: "text", text: encodeJsonText(saved) }],
                });
              }
              const metadata = {
                ...page,
                screenshot: {
                  mimeType: "image/png" as const,
                  width: screenshot.width,
                  height: screenshot.height,
                },
                ...(screenshotPath === undefined ? {} : { screenshotPath }),
              };
              const bounded = boundSnapshotMetadata(metadata);
              return new McpSchema.CallToolResult({
                isError: false,
                structuredContent:
                  bounded.omitted.length === 0
                    ? bounded.value
                    : { ...bounded.value, omitted: bounded.omitted },
                content: [
                  {
                    type: "text",
                    text: encodeJsonText({
                      url: cutText(snapshot.url, MAX_SNAPSHOT_IDENTIFIER_CHARS),
                    }),
                  },
                  { type: "text", text: bounded.text },
                  ...(bounded.omitted.length === 0
                    ? []
                    : [
                        {
                          type: "text" as const,
                          text: `Snapshot text was bounded. Omitted: ${bounded.omitted.join("; ")}.`,
                        },
                      ]),
                  ...(includeImage && png
                    ? [{ type: "image" as const, data: png, mimeType: "image/png" as const }]
                    : []),
                ],
              });
            }),
          ),
          Effect.provide(saveServices),
          Effect.matchCauseEffect({
            onFailure: previewSnapshotFailure,
            onSuccess: Effect.succeed,
          }),
        );
      }),
  });
});

interface ImageToolResult {
  readonly screenshot: {
    readonly mimeType: "image/png";
    readonly data: string;
    readonly width: number;
    readonly height: number;
  };
  readonly [key: string]: unknown;
}

/** Expose only undescribed failures' tags; remote messages may contain renderer or device output. */
const imageToolFailure =
  <E>(toolName: string, operation: string, failureText: string | ((error: E) => string)) =>
  (cause: Cause.Cause<E>) => {
    if (Cause.hasInterrupts(cause) || cause.reasons.some(Cause.isDieReason)) {
      return Effect.failCause(cause).pipe(Effect.orDie);
    }
    const failures = cause.reasons.filter(Cause.isFailReason);
    const firstFailure = failures[0]?.error;
    const errorTag =
      typeof firstFailure === "object" &&
      firstFailure !== null &&
      "_tag" in firstFailure &&
      typeof firstFailure._tag === "string"
        ? firstFailure._tag
        : `${toolName}Error`;
    const message =
      typeof failureText === "string" || failures[0] === undefined
        ? undefined
        : failureText(failures[0].error);
    const result = new McpSchema.CallToolResult({
      isError: true,
      structuredContent: {
        error: {
          _tag: errorTag,
          operation,
          failureCount: failures.length,
          ...(message === undefined ? {} : { message }),
        },
      },
      // Some clients show only the text content and others only structuredContent, so both carry it.
      content: [
        {
          type: "text",
          text: typeof failureText === "string" ? failureText : (message ?? `${toolName} failed.`),
        },
      ],
    });
    return Effect.logWarning(`${toolName} failed`, {
      operation,
      errorTag,
      failureCount: failures.length,
    }).pipe(Effect.as(result));
  };

/**
 * `McpServer.toolkit` serializes every result as JSON text, which is the wrong
 * shape for a screenshot: the model needs image content.
 */
const registerImageTool = Effect.fn("McpHttpServer.registerImageTool")(function* <
  T extends Tool.Any,
  E,
  R,
>(
  tool: T,
  handle: (payload: Schema.Json) => Effect.Effect<{ readonly encodedResult: unknown }, E, R>,
  provide: (
    effect: Effect.Effect<{ readonly encodedResult: unknown }, E, R>,
  ) => Effect.Effect<
    { readonly encodedResult: unknown },
    E,
    McpInvocationContext.McpInvocationContext
  >,
  operation: string,
  failureText: string | ((error: E) => string),
) {
  const server = yield* McpServer.McpServer;
  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: tool.name,
      description: Tool.getDescription(tool),
      inputSchema: advertisedJsonSchema(tool),
      annotations: {
        ...Context.getOption(tool.annotations, Tool.Title).pipe(
          Option.map((title) => ({ title })),
          Option.getOrUndefined,
        ),
        readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
        destructiveHint: Context.get(tool.annotations, Tool.Destructive),
        idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
        openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
      },
    }),
    annotations: tool.annotations,
    handle: (payload) =>
      Effect.withFiber((fiber) => {
        const invocation = Context.getUnsafe(
          fiber.context,
          McpInvocationContext.McpInvocationContext,
        );
        return provide(handle(payload)).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.matchCauseEffect({
            onFailure: imageToolFailure(tool.name, operation, failureText),
            onSuccess: ({ encodedResult }) => {
              const { screenshot, ...rest } = encodedResult as ImageToolResult;
              const metadata = {
                ...rest,
                screenshot: {
                  mimeType: screenshot.mimeType,
                  width: screenshot.width,
                  height: screenshot.height,
                },
              };
              return Effect.succeed(
                new McpSchema.CallToolResult({
                  isError: false,
                  structuredContent: metadata,
                  content: [
                    { type: "text", text: JSON.stringify(metadata) },
                    {
                      type: "image" as const,
                      data: new Uint8Array(Buffer.from(screenshot.data, "base64")),
                      mimeType: screenshot.mimeType,
                    },
                  ],
                }),
              );
            },
          }),
        );
      }),
  });
});

const registerDeviceScreenshot = Effect.fn("McpHttpServer.registerDeviceScreenshot")(function* () {
  const devices = yield* DeviceService.DeviceService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const built = yield* decodeAsAdvertised(DeviceScreenshotToolkit);
  yield* registerImageTool(
    DeviceScreenshotTool,
    (payload) =>
      built
        .handle("device_screenshot", payload)
        .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
    (effect) =>
      effect.pipe(
        Effect.provideService(DeviceService.DeviceService, devices),
        Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
      ),
    "screenshot",
    (error) => {
      if (!isDeviceToolError(error)) {
        return isOrchestratorMcpFailure(error)
          ? error.message
          : (parameterValidationMessage(error) ?? "Device screenshot failed.");
      }
      return error._tag === "DeviceOperationError" && error.reason === "hub_rejected"
        ? `${error.message} Call device_list to check the device state, and device_open if it needs to be reopened.`
        : error.message;
    },
  );
});

const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);
const isDeviceToolError = Schema.is(DeviceToolError);

const registerHtmlPreview = Effect.fn("McpHttpServer.registerHtmlPreview")(function* () {
  const htmlRender = yield* HtmlRender.HtmlRender;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const built = yield* decodeAsAdvertised(HtmlPreviewToolkit);
  yield* registerImageTool(
    HtmlPreviewTool,
    (payload) =>
      built
        .handle("html_preview", payload)
        .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
    (effect) =>
      effect.pipe(
        Effect.provideService(HtmlRender.HtmlRender, htmlRender),
        Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
      ),
    "preview",

    (error) =>
      isOrchestratorMcpFailure(error) || AiError.isAiError(error)
        ? error.message
        : "HTML preview failed.",
  );
});

/**
 * Tools that hand work to another thread's agent: they create it, message it,
 * steer it, or move context into it. Their events name the receiving agent too.
 */
const HANDOFF_TOOLS: ReadonlySet<string> = new Set([
  "delegate_task",
  "create_threads",
  "thread_launch",
  "thread_send",
  "thread_send_attachments",
  "schedule_task",
  "run_scheduled_task_now",
]);

/** Tool actions that hand work over with only a `{ sequence }` result; the input names the thread. */
const INPUT_TARGET_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  queue: new Set(["edit", "promote_to_steer"]),
  pending_request: new Set(["respond"]),
};

/** Tool actions that hand work over and name the receiving thread in their result. */
const RESULT_TARGET_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  thread_transfer: new Set(["fork", "merge_back"]),
};

const hasAction = (
  actions: Readonly<Record<string, ReadonlySet<string>>>,
  tool: string,
  args: unknown,
) =>
  actions[tool]?.has(String((args as { readonly action?: unknown } | null | undefined)?.action)) ===
  true;

const isInputTargetHandoff = (tool: string, args: unknown) =>
  hasAction(INPUT_TARGET_ACTIONS, tool, args);

const resultThreadKeys = ["childThreadId", "targetThreadId", "boundThreadId", "threadId"] as const;

/** Thread ids a handoff tool result names: the thread that received the work. */
const resultThreadIds = (content: unknown): ReadonlyArray<string> => {
  if (typeof content !== "object" || content === null) return [];
  const record = content as Readonly<Record<string, unknown>>;
  if (Array.isArray(record.threads)) return record.threads.flatMap(resultThreadIds);
  const key = resultThreadKeys.find((candidate) => typeof record[candidate] === "string");
  return key === undefined ? [] : [record[key] as string];
};

/**
 * Thread ids that received a handoff. The input's `threadId` is used only after
 * the call succeeded, so it is one the handler already resolved and authorized.
 */
const handoffTargetIds = (
  tool: string,
  args: unknown,
  result: McpSchema.CallToolResult | undefined,
): ReadonlyArray<string> => {
  if (!isInputTargetHandoff(tool, args)) return resultThreadIds(result?.structuredContent);
  if (result === undefined || toolOutcome(result).outcome !== "ok") return [];
  const threadId = (args as { readonly threadId?: unknown } | null | undefined)?.threadId;
  return typeof threadId === "string" ? [threadId] : [];
};

/** Tool analytics must never include IDs, prompts or free text. */
const withToolAnalytics =
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* <A, E, R>(registration: Effect.Effect<A, E, R>) {
    const server = yield* McpServer.McpServer;
    const analytics = yield* Effect.serviceOption(AnalyticsService.AnalyticsService);
    if (Option.isNone(analytics)) return yield* registration;
    const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const threads = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
    const shellOf = (threadId: string) =>
      Option.isNone(threads)
        ? Effect.succeed(null)
        : threads.value
            .getThreadShell(ThreadId.make(threadId))
            .pipe(Effect.orElseSucceed(() => null));
    // Delegation depth: parents walked from the caller, capped.
    const depthOf =
      /* Request instrumentation already owns the span; keep this helper in that context. */
      Effect.fnUntraced(function* (thread: AgentThread) {
        let depth = 0;
        let parentId =
          thread.lineage.relationshipToParent === "subagent" ? thread.lineage.parentThreadId : null;
        while (parentId !== null && depth < MAX_REPORTED_DEPTH) {
          depth += 1;
          const parent = yield* shellOf(parentId);
          parentId =
            parent?.lineage.relationshipToParent === "subagent"
              ? parent.lineage.parentThreadId
              : null;
        }
        return depth;
      });
    // Whether the caller's active run was started by a scheduled task.
    const scheduledRunOf = (threadId: string, runId: RunId | null) =>
      Option.isNone(threads) || runId === null
        ? Effect.succeed(false)
        : Effect.gen(function* () {
            const id = ThreadId.make(threadId);
            const { runs } = yield* threads.value.getThreadRecords(id, ["runs"], {
              runIds: [runId],
            });
            const run = runs.find((candidate) => candidate.id === runId);
            if (run === undefined) return false;
            const messages = yield* threads.value.getMessagesById(id, [run.userMessageId]);
            return messages.get(run.userMessageId)?.scheduledTaskId !== undefined;
          }).pipe(Effect.orElseSucceed(() => false));
    const record =
      /* Request instrumentation already owns the span; keep this helper in that context. */
      Effect.fnUntraced(
        function* (
          tool: string,
          args: unknown,
          result: McpSchema.CallToolResult | undefined,
          durationMs: number,
        ) {
          const handoff =
            HANDOFF_TOOLS.has(tool) ||
            isInputTargetHandoff(tool, args) ||
            hasAction(RESULT_TARGET_ACTIONS, tool, args);
          const outcome = toolOutcome(result);
          // Agents call status, read, and preview tools in tight loops, so an
          // event per successful call floods analytics. Only failures count there.
          if (!handoff && outcome.outcome === "ok") return;
          // Client credentials (no calling thread) report an unknown caller.
          const invocation = Option.getOrUndefined(
            yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
          )?.thread;
          const providers = Option.isSome(registry) ? yield* registry.value.getProviders : [];
          // Only handoff tools pay for thread lookups; the rest report the
          // caller's provider from the credential.
          const caller =
            handoff && invocation !== undefined
              ? ((yield* shellOf(invocation.threadId)) ?? undefined)
              : undefined;
          const targetIds = handoff
            ? [...new Set(handoffTargetIds(tool, args, result))].filter(
                (threadId) => threadId !== invocation?.threadId,
              )
            : [];
          const targets = yield* Effect.forEach(targetIds, shellOf);
          for (const properties of agentToolProperties({
            tool,
            providers,
            caller,
            ...(invocation === undefined
              ? {}
              : { callerProviderInstanceId: invocation.providerInstanceId }),
            ...(caller === undefined || invocation === undefined
              ? {}
              : {
                  callerDepth: yield* depthOf(caller),
                  callerScheduledRun: yield* scheduledRunOf(
                    invocation.threadId,
                    caller.activeRunId,
                  ),
                }),
            targets: targets.filter((thread) => thread !== null),
            outcome,
            ...(handoff
              ? { settings: handoffSettings(tool, args, result?.structuredContent) }
              : {}),
            durationMs,
          })) {
            yield* analytics.value.record("mcp.tool.invoked", properties);
          }
        },
        (effect, _tool, _args, _result, _durationMs) => effect.pipe(Effect.ignoreCause),
      );
    const recordingServer = McpServer.McpServer.of({
      ...server,
      addTool: Effect.fn("McpServer.addTool", { attributes: routineSpan })(function (options) {
        return server.addTool({
          ...options,
          handle:
            /* Request instrumentation already owns the span; keep this helper in that context. */
            Effect.fnUntraced(function* (payload) {
              const startedAt = yield* Clock.currentTimeMillis;
              return yield* options.handle(payload).pipe(
                Effect.onExit((exit) => {
                  const result = exit._tag === "Success" ? exit.value : undefined;
                  // A call that asks for input is retried with it, and that call is the one counted.
                  if (result instanceof McpSchema.InputRequired) return Effect.void;
                  // Handoff tools look up threads to record; the response must not wait on them.
                  return Clock.currentTimeMillis.pipe(
                    Effect.flatMap((endedAt) =>
                      record(options.tool.name, payload, result, endedAt - startedAt),
                    ),
                    Effect.forkDetach,
                    Effect.asVoid,
                  );
                }),
              );
            }),
        });
      }),
    });
    return yield* registration.pipe(Effect.provideService(McpServer.McpServer, recordingServer));
  });

const SCREENSHOT_TOOLS: ReadonlySet<string> = new Set([
  "preview_snapshot",
  "device_screenshot",
  "html_preview",
]);

/** A screenshot tool's images and details, in the shape an MCP result takes on a tool item. */
const isCallToolResult = Schema.is(McpSchema.CallToolResult);

function screenshotToolOutput(result: unknown): Record<string, unknown> | undefined {
  if (!isCallToolResult(result) || result.isError === true) return undefined;
  const images = result.content.flatMap((block) => {
    if (block.type !== "image") return [];
    const data = Buffer.from(block.data).toString("base64");
    return data.length <= MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH
      ? [{ type: "image", mimeType: block.mimeType, data }]
      : [];
  });
  const details = Predicate.isObject(result.structuredContent)
    ? (result.structuredContent as Record<string, unknown>)
    : undefined;
  if (images.length === 0) return details;
  return {
    content: images.slice(0, MAX_TOOL_OUTPUT_IMAGES),
    ...(details === undefined ? {} : { structuredContent: details }),
  };
}

/**
 * ACP runtimes and Code Mode wrappers can drop or replace structured MCP tool results on
 * completion. Recording each thread-scoped call's compact result before returning lets adapters
 * recover sent messages, IDs, counts, and error flags without depending on output passthrough.
 */
const withToolResultCapture = Effect.fn("McpHttpServer.withToolResultCapture")(function* <A, E, R>(
  registration: Effect.Effect<A, E, R>,
) {
  const server = yield* McpServer.McpServer;
  const mcpSessions = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
  if (Option.isNone(mcpSessions)) {
    return yield* registration;
  }
  const capturingServer = McpServer.McpServer.of({
    ...server,
    addTool: Effect.fn("McpServer.addTool", { attributes: routineSpan })(function (options) {
      const toolName = options.tool.name;
      // html_render tracks its own path/hash recovery with publish cleanup in HtmlRender.
      if (toolName === HTML_RENDER_TOOL_NAME || isMemoryTool(toolName)) {
        return server.addTool(options);
      }
      return server.addTool({
        ...options,
        // Untraced: withToolSpans already opens a span per tool call.
        handle: Effect.fnUntraced(function* (payload) {
          const scopeOption = yield* Effect.serviceOption(
            McpInvocationContext.McpInvocationContext,
          );
          const thread = Option.getOrUndefined(scopeOption)?.thread;
          const epoch =
            thread === undefined
              ? undefined
              : yield* mcpSessions.value.toolResultEpoch(thread.threadId);
          return yield* options.handle(payload).pipe(
            Effect.onExit(
              Effect.fnUntraced(function* (exit) {
                if (thread === undefined) return;
                if (exit._tag === "Success" && exit.value instanceof McpSchema.InputRequired) {
                  return;
                }
                if (exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)) {
                  return;
                }
                const screenshot =
                  exit._tag === "Success" &&
                  SCREENSHOT_TOOLS.has(resolveT3McpToolId(toolName) ?? toolName) &&
                  (yield* mcpSessions.value.areToolResultImagesRecovered(thread.providerInstanceId))
                    ? screenshotToolOutput(exit.value)
                    : undefined;
                const output =
                  exit._tag === "Success"
                    ? (screenshot ?? compactT3McpToolOutput(toolName, exit.value))
                    : { isError: true };
                if (output === undefined) return;
                yield* mcpSessions.value.recordToolResult(
                  thread.threadId,
                  toolName,
                  payload,
                  output,
                  { providerSessionId: thread.providerSessionId, epoch },
                );
              }),
            ),
          );
        }),
      });
    }),
  });
  return yield* registration.pipe(Effect.provideService(McpServer.McpServer, capturingServer));
});

/** Each tool call gets a span named for its tool; arguments stay out, as they carry prompts and IDs. */
const withToolSpans = Effect.fn("McpHttpServer.withToolSpans")(function* <A, E, R>(
  registration: Effect.Effect<A, E, R>,
) {
  const server = yield* McpServer.McpServer;
  const tracingServer = McpServer.McpServer.of({
    ...server,
    addTool: Effect.fn("McpServer.addTool", { attributes: routineSpan })(function (options) {
      const name = options.tool.name;
      return server.addTool({
        ...options,
        // Never the current span: Toolkit.handle annotates that one with the raw arguments.
        handle: (payload) =>
          Effect.useSpan(
            `mcp.tool.${name}`,
            {
              attributes: {
                "rpc.system": "mcp",
                "rpc.method": "tools/call",
                "mcp.tool.name": name,
              },
            },
            () =>
              isMemoryTool(name)
                ? options
                    .handle(payload)
                    .pipe(
                      Effect.provideService(Toolkit.RecordToolArguments, false),
                      Effect.withTracerEnabled(false),
                    )
                : options.handle(payload),
          ),
      });
    }),
  });
  return yield* registration.pipe(Effect.provideService(McpServer.McpServer, tracingServer));
});

/**
 * A toolkit handler returns its tool's result type, so it cannot answer with a request for the
 * client's input. It leaves one in `McpClientInput` and ends, and that request is the answer.
 */
const withClientInput = Effect.fn("McpHttpServer.withClientInput")(function* <A, E, R>(
  registration: Effect.Effect<A, E, R>,
) {
  const server = yield* McpServer.McpServer;
  const sessions = Option.getOrUndefined(
    yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions),
  );
  const askingServer = McpServer.McpServer.of({
    ...server,
    addTool: Effect.fn("McpServer.addTool", { attributes: routineSpan })(function (options) {
      return server.addTool({
        ...options,
        handle: Effect.fnUntraced(function* (payload) {
          const request = yield* Ref.make<McpSchema.InputRequired | undefined>(undefined);
          const exit = yield* options
            .handle(payload)
            .pipe(
              Effect.provideService(McpClientInput.McpClientInput, { request, sessions }),
              Effect.exit,
            );
          return (yield* Ref.get(request)) ?? (yield* exit);
        }),
      });
    }),
  });
  return yield* registration.pipe(Effect.provideService(McpServer.McpServer, askingServer));
});

/** `McpServer.registerToolkit` advertises the full codec schema; agents get the compact one. */
const withAdvertisedSchemas = Effect.fn("McpHttpServer.withAdvertisedSchemas")(function* <
  Tools extends Record<string, Tool.Any>,
  A,
  E,
  R,
>(toolkit: Toolkit.Toolkit<Tools>, registration: Effect.Effect<A, E, R>) {
  const server = yield* McpServer.McpServer;
  const tools: Record<string, Tool.Any> = toolkit.tools;
  const advertisingServer = McpServer.McpServer.of({
    ...server,
    addTool: Effect.fn("McpServer.addTool", { attributes: routineSpan })(function (options) {
      const tool = tools[options.tool.name];
      return server.addTool(
        tool === undefined
          ? options
          : {
              ...options,
              tool: new McpSchema.Tool({
                ...options.tool,
                inputSchema: advertisedJsonSchema(tool),
                ...(options.tool.outputSchema === undefined
                  ? {}
                  : { outputSchema: canonicalizeJsonSchema(options.tool.outputSchema) }),
              }),
            },
      );
    }),
  });
  return yield* registration.pipe(Effect.provideService(McpServer.McpServer, advertisingServer));
});

/** Hands each call the services its registration was built with; the request's own still win. */
const provideRegistrationServices = <Services>() =>
  McpServer.middleware<{ provides: Services }>()(
    Effect.map(
      Effect.context<Services>(),
      (services) => (effect) =>
        Effect.updateContext(effect, (request: Context.Context<never>) =>
          Context.merge(services, request),
        ),
    ),
  );

/**
 * Tools declare their handler services as request-level dependencies. Those
 * built with the server are provided here; `McpInvocationContext` is left to
 * the transport, whose auth middleware resolves it per request.
 */
export const toolkitRegistration = <Tools extends Record<string, Tool.Any>, EX, RX>(
  toolkit: Toolkit.Toolkit<Tools>,
  handlers: McpToolAccess.HandlersLayer<Tools, EX, RX>,
) =>
  Layer.effectDiscard(
    withToolAnalytics(
      withToolResultCapture(
        withToolSpans(
          withClientInput(
            withAdvertisedSchemas(toolkit, McpServer.registerToolkit(decodeAsAdvertised(toolkit))),
          ),
        ),
      ),
    ),
  ).pipe(
    Layer.provide(
      provideRegistrationServices<
        Exclude<Tool.Requirements<Tools[keyof Tools]>, McpInvocationContext.McpInvocationContext>
      >().layer,
    ),
    Layer.provide(McpServer.McpServer.layer),
    Layer.provide(McpToolAccess.HandlersLayer.layer(handlers)),
  );

const imageToolRegistration = <Tools extends Record<string, Tool.Any>, A, E, R, EX, RX>(
  register: Effect.Effect<A, E, R>,
  handlers: McpToolAccess.HandlersLayer<Tools, EX, RX>,
) =>
  Layer.effectDiscard(withToolAnalytics(withToolResultCapture(withToolSpans(register)))).pipe(
    Layer.provide(McpToolAccess.HandlersLayer.layer(handlers)),
  );

export const layerHtmlToolkit = Layer.mergeAll(
  toolkitRegistration(HtmlRenderToolkit, HtmlHandlers.layerRender),
  imageToolRegistration(registerHtmlPreview(), HtmlHandlers.layerPreview),
).pipe(Layer.provide(HtmlRender.layer));

const layerPreviewStandardToolkitRegistration = toolkitRegistration(
  PreviewStandardToolkit,
  PreviewHandlers.layerStandard,
);

const layerPreviewSnapshotRegistration = imageToolRegistration(
  registerPreviewSnapshot(),
  PreviewHandlers.layerSnapshot,
);

export const layerPreviewToolkit = Layer.mergeAll(
  layerPreviewStandardToolkitRegistration,
  layerPreviewSnapshotRegistration,
);

export const layerOrchestratorToolkit = toolkitRegistration(
  OrchestratorToolkit,
  OrchestratorHandlers.layer,
).pipe(Layer.provide(OrchestratorMcpService.layer), Layer.provide(ThreadMetadataMcpService.layer));

export const layerThreadToolkit = toolkitRegistration(ThreadToolkit, ThreadHandlers.layer);
export const layerMemoryToolkit = toolkitRegistration(MemoryToolkit, MemoryHandlers.layer).pipe(
  Layer.provide(
    McpServer.visibility(({ target }) =>
      Effect.serviceOption(McpInvocationContext.McpInvocationContext).pipe(
        Effect.flatMap(
          (scope) =>
            Option.getOrUndefined(scope)?.memoryToolVisible?.(target) ?? Effect.succeed(false),
        ),
      ),
    ).layer,
  ),
);
export const layerProposalsToolkit = toolkitRegistration(ProposalsToolkit, ProposalsHandlers.layer);
const layerWorkflowToolkit = toolkitRegistration(WorkflowToolkit, WorkflowHandlers.layer);

export const layerMessageToolkit = toolkitRegistration(MessageToolkit, MessageHandlers.layer);

const layerWorktreeToolkitRegistration = toolkitRegistration(
  WorktreeToolkit,
  WorktreeHandlers.layer,
).pipe(Layer.provide(WorktreeMcpService.layer));

const layerPreviewControlsRegistration = toolkitRegistration(
  PreviewControlsToolkit,
  PreviewControlsHandlers.layer,
);

const layerEnvironmentToolkit = toolkitRegistration(
  EnvironmentToolkit,
  EnvironmentHandlers.layer,
).pipe(Layer.provide(ThreadCommandExecutor.layer));

const layerThemeToolkit = toolkitRegistration(ThemeToolkit, ThemeHandlers.layer).pipe(
  Layer.provide(ThreadCommandExecutor.layer),
);

export const layerProjectRegistration = toolkitRegistration(ProjectToolkit, ProjectHandlers.layer);

// Reports may name any tool this server advertises, read when a report arrives.
const layerFeedbackToolkit = toolkitRegistration(FeedbackToolkit, FeedbackHandlers.layer).pipe(
  Layer.provide(
    Layer.unwrap(
      Effect.map(McpServer.McpServer, (server) =>
        Feedback.layer(() => server.tools.map(({ tool }) => tool.name).toSorted(compareStableKey)),
      ),
    ),
  ),
);

export const layerAttachmentToolkit = toolkitRegistration(
  AttachmentToolkit,
  AttachmentHandlers.layer,
);

export const layerPullRequestsToolkit = toolkitRegistration(
  PullRequestsToolkit,
  PullRequestsHandlers.layer,
).pipe(Layer.provide(PullRequestWatchService.layer));

const layerIssuesToolkit = toolkitRegistration(IssuesToolkit, IssuesHandlers.layer);

const layerDeviceStandardToolkitRegistration = toolkitRegistration(
  DeviceStandardToolkit,
  DeviceHandlers.layerStandard,
);

const layerDeviceScreenshotRegistration = imageToolRegistration(
  registerDeviceScreenshot(),
  DeviceHandlers.layerScreenshot,
);

export const layerDeviceToolkit = Layer.mergeAll(
  layerDeviceStandardToolkitRegistration,
  layerDeviceScreenshotRegistration,
);

/**
 * `McpServer` for in-process calls, which provide `McpInvocationContext`
 * around `callTool` as the auth middleware does for each /mcp request.
 */
export const layerInProcessMcpServer = McpServer.middleware<{
  provides: McpInvocationContext.McpInvocationContext;
}>()(
  (effect) =>
    Effect.flatMap(
      Effect.serviceOption(McpInvocationContext.McpInvocationContext),
      Option.match({
        onNone: () => Effect.die("Provide McpInvocationContext around the in-process MCP call."),
        onSome: (scope) =>
          Effect.provideService(effect, McpInvocationContext.McpInvocationContext, scope),
      }),
    ),
  { global: true },
).pipe(Layer.provideMerge(McpServer.McpServer.layer));

export const layerMcpTransport = <RA, RE, RR>(registrations: Layer.Layer<RA, RE, RR>) => {
  const serverRef: McpServerRef = { current: undefined };
  const captureServer = Layer.effectDiscard(
    Effect.map(McpServer.McpServer, (server) => {
      serverRef.current = server;
    }),
  );
  return McpServer.layerHttp({
    name: "workspace",
    version: packageJson.version,
    path: MCP_HTTP_PATH,
    protocols: mcpProtocols,
    allowSessionTermination: true,
    registrations: Layer.mergeAll(registrations, captureServer),
  }).pipe(Layer.provide(makeMcpAuthMiddlewareLayer(serverRef)));
};

/** Every tool the zxcz Code MCP server advertises. AgentContextBudget.test.ts measures this set. */
export const layerTools = Layer.mergeAll(
  layerPreviewToolkit,
  layerOrchestratorToolkit,
  layerThreadToolkit,
  layerWorkflowToolkit,
  layerProposalsToolkit,
  layerMemoryToolkit,
  layerAttachmentToolkit,
  layerProjectRegistration,
  layerFeedbackToolkit,
  layerEnvironmentToolkit,
  layerThemeToolkit,
  layerPreviewControlsRegistration,
  layerWorktreeToolkitRegistration,
  layerPullRequestsToolkit,
  layerIssuesToolkit,
  layerDeviceToolkit,
  layerHtmlToolkit,
  layerMessageToolkit,
);

const enabledWhenFallbackClient = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "workspace", version: "0.0.0" },
} as const;

const isToolRegistrationEnabled = (
  annotations: Context.Context<never>,
  initializePayload?: (typeof McpSchema.Initialize.payloadSchema)["Type"],
): boolean => {
  const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
  if (enabledWhen === undefined) return true;
  if (initializePayload !== undefined) return enabledWhen(initializePayload);
  const fiber = Fiber.getCurrent();
  const client = fiber
    ? Context.getOrUndefined(fiber.context, McpSchema.McpServerClient)
    : undefined;
  return enabledWhen(client?.initializePayload ?? enabledWhenFallbackClient);
};

const layerToolExposure = Layer.effect(
  McpToolExposure.McpToolExposure,
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return McpToolExposure.make(
      () =>
        server.tools
          .toSorted((a, b) => compareStableKey(a.tool.name, b.tool.name))
          .map(({ tool, annotations }) => ({
            name: tool.name,
            description: tool.description ?? "",
            inputSchema: tool.inputSchema,
            isEnabled: () => isToolRegistrationEnabled(annotations),
            requiresPrivateMemory: isMemoryTool(tool.name),
          })),
      () => server.notifications["notifications/tools/list_changed"]({}),
      { sortTiesByName: true },
    );
  }),
);

const isMcpInvalidParams = Schema.is(McpSchema.InvalidParams);
const isMcpInternalError = Schema.is(McpSchema.InternalError);

/**
 * agy requires a display-only `toolSummary` on every MCP call and models copy it into the
 * proxied arguments, where the target tool's strict argument check would reject the call.
 */
const withoutUndeclaredToolSummary = (
  args: Record<string, unknown>,
  inputSchema: unknown,
): Record<string, unknown> => {
  if (!("toolSummary" in args)) return args;
  const properties = Predicate.isObject(inputSchema)
    ? (inputSchema as { readonly properties?: unknown }).properties
    : undefined;
  if (Predicate.isObject(properties) && "toolSummary" in properties) return args;
  const { toolSummary: _toolSummary, ...rest } = args;
  return rest;
};

/**
 * Runs a deferred zxcz Code MCP tool by name for ACP harnesses that freeze their tool list
 * per turn. Registered directly on `McpServer` so image results pass through intact.
 */
const registerToolCall = Effect.fn("McpHttpServer.registerToolCall")(function* () {
  const server = yield* McpServer.McpServer;
  const annotations = Context.make(
    McpSchema.EnabledWhen,
    McpInvocationContext.hiddenFromOutsideClients,
  );
  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: McpToolExposure.TOOL_CALL,
      description:
        "Invoke any workspace MCP tool by exact name (find schemas with tool_search first).",
      inputSchema: canonicalizeJsonSchema({
        type: "object",
        properties: {
          name: { type: "string", description: "Exact workspace MCP tool name." },
          arguments: { type: "object", description: "Arguments object for that tool." },
        },
        required: ["name"],
      }),
      annotations: {
        readOnlyHint: false,
        openWorldHint: false,
      },
    }),
    annotations,
    handle: (payload) =>
      Effect.withFiber((fiber) => {
        const invocation = Context.getOrUndefined(
          fiber.context,
          McpInvocationContext.McpInvocationContext,
        );
        if (invocation?.thread === undefined) {
          return Effect.fail(
            new McpSchema.InvalidParams({
              message: "tool_call requires an active workspace thread session.",
            }),
          );
        }
        const record =
          typeof payload === "object" && payload !== null && !Array.isArray(payload)
            ? (payload as Record<string, unknown>)
            : undefined;
        const unknownKeys = record
          ? Object.keys(record).filter(
              (key) => key !== "name" && key !== "arguments" && key !== "toolSummary",
            )
          : [];
        if (unknownKeys.length > 0) {
          return Effect.fail(
            new McpSchema.InvalidParams({
              message: unknownArgumentsMessage(unknownKeys, "name, arguments"),
            }),
          );
        }
        const rawName = typeof record?.name === "string" ? record.name.trim() : "";
        if (rawName.length === 0) {
          return Effect.fail(new McpSchema.InvalidParams({ message: "name is required." }));
        }
        const name = resolveLegacyT3ToolAlias(rawName);
        if (name === McpToolExposure.TOOL_CALL || name === McpToolExposure.TOOL_SEARCH) {
          return Effect.fail(
            new McpSchema.InvalidParams({ message: `Cannot invoke '${name}' via tool_call.` }),
          );
        }
        const rawArgs = record?.arguments;
        if (
          rawArgs !== undefined &&
          (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))
        ) {
          return Effect.fail(
            new McpSchema.InvalidParams({ message: "arguments must be a JSON object." }),
          );
        }
        const requestContext = Context.getOrUndefined(fiber.context, McpSchema.McpRequestContext);
        const client =
          Context.getOrUndefined(fiber.context, McpSchema.McpServerClient) ??
          McpSchema.McpServerClient.of({
            clientId: 0,
            clientCapabilities: requestContext?.clientCapabilities ?? {},
            clientInfo: requestContext?.clientInfo ?? enabledWhenFallbackClient.clientInfo,
            protocolVersion: enabledWhenFallbackClient.protocolVersion,
            initializePayload: {
              protocolVersion: enabledWhenFallbackClient.protocolVersion,
              capabilities: requestContext?.clientCapabilities ?? {},
              clientInfo: requestContext?.clientInfo ?? enabledWhenFallbackClient.clientInfo,
            },
            getClient: Effect.die("Stateless MCP requests do not expose a client RPC handle."),
          });
        const permitted = isMemoryTool(name)
          ? (invocation.memoryToolVisible?.(name) ?? Effect.succeed(false))
          : Effect.succeed(true);
        return permitted.pipe(
          Effect.flatMap((visible) =>
            visible
              ? server.callTool({
                  name,
                  arguments: withoutUndeclaredToolSummary(
                    (rawArgs as Record<string, unknown> | undefined) ?? {},
                    server.tools.find((candidate) => candidate.tool.name === name)?.tool
                      .inputSchema,
                  ),
                })
              : Effect.fail(new McpSchema.InvalidParams({ message: "Tool is unavailable." })),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.catch(
            (
              error,
            ): Effect.Effect<
              McpSchema.CallToolResult,
              McpSchema.InternalError | McpSchema.InvalidParams
            > => {
              if (isMcpInvalidParams(error)) {
                if (isMemoryTool(name)) return Effect.fail(error);
                const entry = server.tools.find(
                  (candidate) =>
                    candidate.tool.name === name &&
                    isToolRegistrationEnabled(candidate.annotations, client.initializePayload),
                );
                if (entry !== undefined) {
                  return Effect.succeed(
                    new McpSchema.CallToolResult({
                      isError: true,
                      content: [
                        {
                          type: "text",
                          text: `${error.message}\nExpected inputSchema: ${encodeJsonText(entry.tool.inputSchema)}`,
                        },
                      ],
                    }),
                  );
                }
                if (name !== rawName && error.message === `Tool '${name}' not found`) {
                  return Effect.fail(
                    new McpSchema.InvalidParams({ message: `Tool '${rawName}' not found` }),
                  );
                }
                return Effect.fail(error);
              }
              return Effect.fail(
                isMcpInternalError(error)
                  ? error
                  : new McpSchema.InternalError({ message: error.message }),
              );
            },
          ),
        );
      }),
  });
});

/**
 * A provider session sending `MCP_TOOL_EXPOSURE_HEADER` (`deferred` or `deferred-proxy`)
 * lists only its core set (plus any tools dynamically loaded in `deferred` mode).
 * Calls are never gated, and every other client lists everything except `tool_search`/`tool_call`.
 */
const layerDeferredListing = McpServer.visibility(
  Effect.gen(function* () {
    const exposure = yield* McpToolExposure.McpToolExposure;
    // Untraced: it runs once per tool on every list request.
    return Effect.fnUntraced(function* ({ method, target, headers }: McpServer.MiddlewareOptions) {
      if (method !== "tools/list") return true;
      const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
      const providerSessionId = Option.getOrUndefined(scope)?.thread?.providerSessionId;
      const mode = parseMcpToolExposureMode(headers[MCP_TOOL_EXPOSURE_HEADER]);
      if (mode === undefined || providerSessionId === undefined) {
        return target !== McpToolExposure.TOOL_SEARCH && target !== McpToolExposure.TOOL_CALL;
      }
      if (!exposure.isListed(providerSessionId, target, mode)) return false;
      return target === "submit_output"
        ? yield* Option.getOrUndefined(scope)?.runOutputRequested ?? Effect.succeed(true)
        : true;
    });
  }),
  { global: true },
);

/** Outside layerTools: the clients its budget measures never list `tool_search` or `tool_call`. */
export const layerToolSearch = Layer.mergeAll(
  toolkitRegistration(ToolSearchToolkit, ToolSearchHandlers.layer),
  Layer.effectDiscard(registerToolCall()),
  layerDeferredListing,
).pipe(Layer.provide(layerToolExposure));

/**
 * A webhook subscription belongs to the outside client's session. Its id is the same for the
 * session's whole life, and a client signs in again rather than refreshing a token, so a new
 * sign-in is a new principal whose subscriptions the old session's end does not touch.
 */
const webhookPrincipal = Effect.serviceOption(McpInvocationContext.McpInvocationContext).pipe(
  Effect.flatMap((scope) => {
    const client = Option.getOrUndefined(scope)?.client;
    return client === undefined
      ? Effect.fail(
          new McpSchema.Forbidden({
            message: "Webhook delivery needs an outside client's sign-in",
          }),
        )
      : Effect.succeed(client.sessionId);
  }),
);

/** Webhooks reach public addresses only, through a client pinned to the address it checked. */
const layerWebhookTransport = Layer.unwrap(
  Effect.gen(function* () {
    const transport = McpWebhookTransport.make(yield* McpWebhookTransport.allowedHosts);
    return Layer.merge(
      Layer.succeed(McpServer.CallbackGuard, {
        allowsPlaintext: transport.allowsPlaintext,
        check: Effect.fn("McpHttpServer.webhookCallbackCheck")(function* (url: URL) {
          return yield* transport
            .check(url)
            .pipe(Effect.mapError((error) => new McpServer.CallbackRejected(error)));
        }),
      }),
      transport.layerClient,
    );
  }).pipe(Effect.orDie),
);

/**
 * Milestones as MCP events (SEP-3415) for outside clients to poll, stream or receive by webhook.
 * Protocol-level, so no thread lists them.
 */
export const layerMilestoneEvents = Layer.effectDiscard(
  Effect.gen(function* () {
    const annotations = Context.make(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);
    const events = yield* MilestoneEvents.make;
    for (const options of events.threads) {
      yield* McpServer.registerEvent({ ...options, annotations });
    }
    // Listed only while Labs → Workflows is on, since no run can reach them otherwise.
    const workflowAnnotations = Context.make(
      McpSchema.EnabledWhen,
      McpInvocationContext.hiddenUnlessWorkflowEvents,
    );
    for (const options of events.workflows) {
      yield* McpServer.registerEvent({ ...options, annotations: workflowAnnotations });
    }
  }),
).pipe(
  Layer.provide(McpServer.layerEventWebhooks({ principal: webhookPrincipal })),
  Layer.provide(layerWebhookTransport),
);

export const layer = layerMcpTransport(
  Layer.mergeAll(layerTools, layerToolSearch, layerMilestoneEvents),
);
