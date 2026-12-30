import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestrationV2LinkedSender,
  OrchestratorMcpFailure,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const Result = Schema.Struct({ modes: Schema.String });
const toolkit = Toolkit.make(
  Tool.make("probe", {
    description: "Returns this request's mode limits.",
    success: Result,
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
  Tool.make("hold", {
    description: "Holds a tool request open.",
    success: Result,
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
  Tool.make("refuse", {
    description: "Refuses the call.",
    success: Result,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
  }),
);

/** A reusable `probe` call to a linked peer, answered by the synthetic HTTP client. */
const makeProbeThrough = Effect.fn(function* (http: HttpClient.HttpClient) {
  const box = descriptorOf("environment-box", "Box");
  const context = yield* Layer.build(
    PeerMcpClient.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, http),
          Layer.mock(PeerLinks.PeerLinks)({
            resolve: () =>
              Effect.succeed({
                link: {
                  environmentId: box.environmentId,
                  label: box.label,
                  urls: ["https://peer.example"],
                  access: "auto",
                  linkedAt: DateTime.makeUnsafe(0),
                  expiresAt: DateTime.makeUnsafe(1),
                  lastReachedAt: null,
                  lastError: null,
                },
                url: "https://peer.example",
                token: "fixture",
                capabilities: box.capabilities,
              }),
            recordOutcome: () => Effect.void,
          }),
        ),
      ),
    ),
  );
  return () =>
    Context.get(context, PeerMcpClient.PeerMcpClient).call({
      environmentId: box.environmentId,
      tool: "probe",
      arguments: {},
      limits: { runtimeMode: "approval-required", interactionMode: "plan" },
      success: Result,
    });
});

const probeThrough = (http: HttpClient.HttpClient) =>
  makeProbeThrough(http).pipe(Effect.map((probe) => probe()));

const probeResult = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  result: { content: [{ type: "text", text: '{"modes":"approval-required/plan"}' }] },
});

it.effect("does not use a peer session after its initialization acknowledgement fails", () =>
  Effect.gen(function* () {
    const requests: Array<readonly [string, string | undefined]> = [];
    let initialized = 0;
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        const body =
          request.body._tag === "Uint8Array"
            ? (JSON.parse(new TextDecoder().decode(request.body.body)) as {
                readonly method: string;
              })
            : { method: "" };
        const session = request.headers["mcp-session-id"];
        requests.push([body.method, session]);
        if (body.method === "initialize") {
          return HttpClientResponse.fromWeb(
            request,
            new Response("", { headers: { "mcp-session-id": `peer-${++initialized}` } }),
          );
        }
        if (body.method === "notifications/initialized") {
          return HttpClientResponse.fromWeb(
            request,
            new Response("", { status: session === "peer-1" ? 503 : 202 }),
          );
        }
        return HttpClientResponse.fromWeb(request, new Response(probeResult));
      }),
    );
    const probe = yield* makeProbeThrough(http);
    expect(yield* probe().pipe(Effect.result)).toMatchObject({
      _tag: "Failure",
      failure: { code: "orchestration_error" },
    });
    expect(requests).toEqual([
      ["initialize", undefined],
      ["notifications/initialized", "peer-1"],
    ]);

    expect(yield* probe()).toEqual({ modes: "approval-required/plan" });
    expect(yield* probe()).toEqual({ modes: "approval-required/plan" });
    expect(requests.slice(2)).toEqual([
      ["initialize", undefined],
      ["notifications/initialized", "peer-2"],
      ["tools/call", "peer-2"],
      ["tools/call", "peer-2"],
    ]);
  }),
);

const refusal = new OrchestratorMcpFailure({
  code: "thread_not_found",
  message: "Thread thread-gone was not found.",
});

const senderToolkit = Toolkit.make(
  Tool.make("sender", {
    description: "Returns the thread this request is made for.",
    success: Schema.Struct({ senderThread: Schema.NullOr(OrchestrationV2LinkedSender) }),
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
);

it.effect("tells the peer which thread a call is made for", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const handlers = McpToolAccess.toLayer(senderToolkit, {
        sender: McpToolAccess.reads(() =>
          McpInvocationContext.McpInvocationContext.pipe(
            Effect.map((scope) => ({ senderThread: scope.client?.senderThread ?? null })),
          ),
        ),
      });
      const box = descriptorOf("environment-box", "Box");
      const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(senderToolkit, handlers));
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      yield* linkTo(links, b);
      // A thread id may hold any character; it arrives as sent.
      const sender = {
        environmentId: EnvironmentId.make("environment-a"),
        threadId: ThreadId.make("import:claude/orc lead"),
        title: "orc lead / opus → fable",
      };
      const call = (input: { readonly sender?: typeof sender }) =>
        client.call({
          environmentId: box.environmentId,
          tool: "sender",
          arguments: {},
          limits: { runtimeMode: "full-access", interactionMode: "default" },
          ...input,
          success: Schema.Struct({ senderThread: Schema.NullOr(OrchestrationV2LinkedSender) }),
        });
      expect(yield* call({ sender })).toEqual({ senderThread: sender });
      expect(yield* call({})).toEqual({ senderThread: null });
      // A long title is cut to whole characters rather than breaking the call.
      const long = yield* call({ sender: { ...sender, title: "🧵".repeat(5000) } });
      expect(long.senderThread?.title).toBe("🧵".repeat(200));
      // A title holding an unpaired surrogate still lets the call through.
      const broken = yield* call({ sender: { ...sender, title: "Review \ud800" } });
      expect(broken.senderThread?.title).toBe("Review \ufffd");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([false, true])(
  "reuses an initialized session before its first call finishes (cancelled: %s)",
  (cancelFirst) =>
    Effect.scoped(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const modes = McpInvocationContext.McpInvocationContext.pipe(
          Effect.map((scope) => {
            const ceiling = McpInvocationContext.clientModeCeiling(scope.client);
            return { modes: `${ceiling.runtimeMode}/${ceiling.interactionMode}` };
          }),
        );
        const handlers = McpToolAccess.toLayer(toolkit, {
          probe: McpToolAccess.reads(() => modes),
          refuse: McpToolAccess.reads(() => Effect.fail(refusal)),
          hold: McpToolAccess.reads(() =>
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(modes),
            ),
          ),
        });
        const box = descriptorOf("environment-box", "Box");
        const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
        const context = yield* Layer.build(
          layerLinkingEnvironment(descriptorOf("environment-a", "A")),
        );
        const links = Context.get(context, PeerLinks.PeerLinks);
        const client = Context.get(context, PeerMcpClient.PeerMcpClient);
        yield* linkTo(links, b);
        const held = yield* client
          .call({
            environmentId: box.environmentId,
            tool: "hold",
            arguments: {},
            limits: { runtimeMode: "full-access", interactionMode: "default" },
            success: Result,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(entered);
        if (cancelFirst) yield* Fiber.interrupt(held);
        const before = (yield* Ref.get(b.bearers)).length;
        expect(
          yield* client.call({
            environmentId: box.environmentId,
            tool: "probe",
            arguments: {},
            limits: { runtimeMode: "approval-required", interactionMode: "plan" },
            success: Result,
          }),
        ).toEqual({ modes: "approval-required/plan" });
        // One tool POST; no second initialize or initialized notification.
        expect((yield* Ref.get(b.bearers)).length - before).toBe(1);
        yield* Deferred.succeed(release, undefined);
        if (!cancelFirst) expect(yield* Fiber.join(held)).toEqual({ modes: "auto/default" });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps a link healthy when the peer refuses a call", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const handlers = McpToolAccess.toLayer(toolkit, {
        probe: McpToolAccess.reads(() => Effect.succeed({ modes: "" })),
        hold: McpToolAccess.reads(() => Effect.succeed({ modes: "" })),
        refuse: McpToolAccess.reads(() => Effect.fail(refusal)),
      });
      const box = descriptorOf("environment-box", "Box");
      const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      yield* linkTo(links, b);
      yield* links.recordOutcome(box.environmentId, { error: "earlier outage" });
      const refused = yield* client
        .call({
          environmentId: box.environmentId,
          tool: "refuse",
          arguments: {},
          limits: { runtimeMode: "full-access", interactionMode: "default" },
          success: Result,
        })
        .pipe(Effect.flip);
      // The agent hears the peer's own refusal; the link answered, so it is not failing.
      expect(refused).toMatchObject({ code: refusal.code, message: refusal.message });
      const link = yield* links.get(box.environmentId);
      expect(link._tag === "Some" ? link.value.lastError : "missing").toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps the expiry the peer answers with, so a used link outlives its first 30 days", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const handlers = McpToolAccess.toLayer(toolkit, {
        probe: McpToolAccess.reads(() => Effect.succeed({ modes: "" })),
        hold: McpToolAccess.reads(() => Effect.succeed({ modes: "" })),
        refuse: McpToolAccess.reads(() => Effect.fail(refusal)),
      });
      const box = descriptorOf("environment-box", "Box");
      const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      const linked = yield* linkTo(links, b);
      const day = 24 * 60 * 60 * 1000;
      const call = client.call({
        environmentId: box.environmentId,
        tool: "probe",
        arguments: {},
        limits: { runtimeMode: "full-access", interactionMode: "default" },
        success: Result,
      });
      const storedExpiry = links
        .get(box.environmentId)
        .pipe(
          Effect.map((link) => (Option.isSome(link) ? link.value.expiresAt.epochMilliseconds : 0)),
        );
      const expiryThere = b.linkedSessions.pipe(
        Effect.map((sessions) => sessions[0]?.expiresAt.epochMilliseconds),
      );
      const linkedAt = linked.linkedAt.epochMilliseconds;
      expect(yield* storedExpiry).toBe(linkedAt + 30 * day);

      yield* TestClock.adjust("20 days");
      yield* call;
      expect(yield* expiryThere).toBe(linkedAt + 50 * day);
      expect(yield* storedExpiry).toBe(linkedAt + 50 * day);

      yield* TestClock.adjust("20 days");
      expect(yield* call).toEqual({ modes: "" });
      expect(yield* storedExpiry).toBe(linkedAt + 70 * day);

      // Idle for the whole window, the link expires on both sides.
      yield* TestClock.adjust("30 days");
      expect((yield* call.pipe(Effect.flip)).code).toBe("capability_denied");
      expect((yield* links.list)[0]?.status).toBe("expired");
      expect(yield* b.linkedSessions).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("renews a missing peer session once and reuses its replacement", () =>
  Effect.gen(function* () {
    const sessionHeaders: Array<string | undefined> = [];
    const statuses = [200, 202, 404, 200, 202, 200, 200, 200];
    const outcomes: Array<string | null> = [];
    const expiries: Array<string> = [];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        const index = sessionHeaders.length;
        sessionHeaders.push(request.headers["mcp-session-id"]);
        const status = statuses[index];
        if (status === undefined) throw new Error("Unexpected retry");
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            index === 7
              ? "{}"
              : index >= 5
                ? JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    result: {
                      content: [{ type: "text", text: '{"modes":"approval-required/plan"}' }],
                    },
                  })
                : "",
            {
              status,
              headers:
                index === 0
                  ? {
                      "mcp-session-id": "old",
                      [McpInvocationContext.LINK_EXPIRES_AT_HEADER]: "1970-01-02T00:00:00.000Z",
                    }
                  : index === 3
                    ? { "mcp-session-id": "renewed" }
                    : {},
            },
          ),
        );
      }),
    );
    const box = descriptorOf("environment-box", "Box");
    const context = yield* Layer.build(
      PeerMcpClient.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(HttpClient.HttpClient, http),
            Layer.mock(PeerLinks.PeerLinks)({
              resolve: () =>
                Effect.succeed({
                  link: {
                    environmentId: box.environmentId,
                    label: box.label,
                    urls: ["https://peer.example"],
                    access: "auto",
                    linkedAt: DateTime.makeUnsafe(0),
                    expiresAt: DateTime.makeUnsafe(1),
                    lastReachedAt: null,
                    lastError: null,
                  },
                  url: "https://peer.example",
                  token: "fixture",
                  capabilities: box.capabilities,
                }),
              recordOutcome: (_, outcome) => Effect.sync(() => outcomes.push(outcome.error)),
              recordExpiry: (_, expiresAt) =>
                Effect.sync(() => expiries.push(DateTime.formatIso(expiresAt))),
            }),
          ),
        ),
      ),
    );
    const client = Context.get(context, PeerMcpClient.PeerMcpClient);
    for (let call = 0; call < 2; call++) {
      expect(
        yield* client.call({
          environmentId: box.environmentId,
          tool: "probe",
          arguments: {},
          limits: { runtimeMode: "approval-required", interactionMode: "plan" },
          success: Result,
        }),
      ).toEqual({ modes: "approval-required/plan" });
    }
    // An answer with neither a result nor an error is the link's problem, not the call's.
    const empty = yield* client
      .call({
        environmentId: box.environmentId,
        tool: "probe",
        arguments: {},
        limits: { runtimeMode: "approval-required", interactionMode: "plan" },
        success: Result,
      })
      .pipe(Effect.flip);
    expect(outcomes).toEqual([null, null, empty.message]);
    // Only the handshake answered with an expiry, and it is kept.
    expect(expiries).toEqual(["1970-01-02T00:00:00.000Z"]);
    expect(sessionHeaders).toEqual([
      undefined,
      "old",
      "old",
      undefined,
      "renewed",
      "renewed",
      "renewed",
      "renewed",
    ]);
  }),
);

it.effect("bounds the session handshake, not a tool call that waits longer", () =>
  Effect.gen(function* () {
    const arrived = yield* Queue.unbounded<number>();
    const answer = yield* Deferred.make<void>();
    let requests = 0;
    const http = HttpClient.make((request) =>
      Effect.gen(function* () {
        const index = requests++;
        yield* Queue.offer(arrived, index);
        // The first initialize, then the next initialized notification, never answer;
        // the third session's tool call answers late.
        if (index === 0 || index === 2) return yield* Effect.never;
        if (index === 5) yield* Deferred.await(answer);
        return HttpClientResponse.fromWeb(
          request,
          new Response(index === 5 ? probeResult : "", {
            status: index === 4 ? 202 : 200,
            headers: { "mcp-session-id": "session" },
          }),
        );
      }),
    );
    const probe = yield* probeThrough(http);

    for (const requestsBeforeStall of [1, 2]) {
      const stalled = yield* probe.pipe(Effect.flip, Effect.forkScoped);
      yield* Queue.takeN(arrived, requestsBeforeStall);
      yield* TestClock.adjust(Duration.seconds(10));
      expect(yield* Fiber.join(stalled)).toMatchObject({
        code: "orchestration_error",
        message: "The linked environment stopped answering.",
      });
    }

    const waiting = yield* Effect.forkScoped(probe);
    yield* Queue.takeN(arrived, 3);
    yield* TestClock.adjust(Duration.minutes(1));
    yield* Deferred.succeed(answer, undefined);
    expect(yield* Fiber.join(waiting)).toEqual({ modes: "approval-required/plan" });
  }),
);

it.effect(
  "negotiates legacy t3_* tool names on older peers only on definitive Tool not found",
  () =>
    Effect.gen(function* () {
      const calledTools: Array<string> = [];
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          const body =
            request.body._tag === "Uint8Array"
              ? (JSON.parse(new TextDecoder().decode(request.body.body)) as {
                  readonly method?: string;
                  readonly params?: { readonly name?: string };
                })
              : {};
          if (body.method === "initialize") {
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
                status: 200,
                headers: { "mcp-session-id": "legacy-session" },
              }),
            );
          }
          if (body.method === "notifications/initialized") {
            return HttpClientResponse.fromWeb(request, new Response("", { status: 202 }));
          }
          const toolName = body.params?.name ?? "";
          calledTools.push(toolName);
          if (toolName === "thread_read") {
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  error: { code: -32602, message: "Tool 'thread_read' not found" },
                }),
                { status: 200 },
              ),
            );
          }
          if (toolName === "t3_thread_read") {
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  result: { content: [{ type: "text", text: '{"modes":"legacy-ok"}' }] },
                }),
                { status: 200 },
              ),
            );
          }
          return HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                error: { code: -32602, message: "Invalid arguments" },
              }),
              { status: 200 },
            ),
          );
        }),
      );
      const box = descriptorOf("environment-legacy-peer", "LegacyBox");
      const context = yield* Layer.build(
        PeerMcpClient.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(HttpClient.HttpClient, http),
              Layer.mock(PeerLinks.PeerLinks)({
                resolve: () =>
                  Effect.succeed({
                    link: {
                      environmentId: box.environmentId,
                      label: box.label,
                      urls: ["https://peer.example"],
                      access: "auto",
                      linkedAt: DateTime.makeUnsafe(0),
                      expiresAt: DateTime.makeUnsafe(1),
                      lastReachedAt: null,
                      lastError: null,
                    },
                    url: "https://peer.example",
                    token: "fixture",
                    capabilities: box.capabilities,
                  }),
                recordOutcome: () => Effect.void,
                recordExpiry: () => Effect.void,
              }),
            ),
          ),
        ),
      );
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);

      expect(
        yield* client.call({
          environmentId: box.environmentId,
          tool: "thread_read",
          arguments: {},
          limits: { runtimeMode: "full-access", interactionMode: "default" },
          success: Result,
        }),
      ).toEqual({ modes: "legacy-ok" });
      // Second call uses the cached legacy prefix without a redundant round-trip.
      expect(
        yield* client.call({
          environmentId: box.environmentId,
          tool: "thread_read",
          arguments: {},
          limits: { runtimeMode: "full-access", interactionMode: "default" },
          success: Result,
        }),
      ).toEqual({ modes: "legacy-ok" });
      // Argument errors are never retried under another name.
      const invalid = yield* client
        .call({
          environmentId: box.environmentId,
          tool: "thread_send",
          arguments: {},
          limits: { runtimeMode: "full-access", interactionMode: "default" },
          success: Result,
        })
        .pipe(Effect.flip);
      expect(invalid.message).toBe("Invalid arguments");
      expect(calledTools).toEqual([
        "thread_read",
        "t3_thread_read",
        "t3_thread_read",
        "t3_thread_send",
      ]);
    }),
);

it.effect("accepts inbound legacy t3_* aliases over HTTP without listing them", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const CurrentToolkit = Toolkit.make(
        Tool.make("thread_read", {
          description: "Current server tool.",
          success: Result,
          dependencies: [McpInvocationContext.McpInvocationContext],
        }),
      );
      const handlers = McpToolAccess.toLayer(CurrentToolkit, {
        thread_read: McpToolAccess.reads(() =>
          Effect.map(McpInvocationContext.McpInvocationContext, (scope) => {
            const ceiling = McpInvocationContext.clientModeCeiling(scope.client);
            return { modes: `${ceiling.runtimeMode}/${ceiling.interactionMode}` };
          }),
        ),
      });
      const box = descriptorOf("environment-current-server", "CurrentBox");
      const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(CurrentToolkit, handlers));
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-old-hub", "OldHub")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      yield* linkTo(links, b);

      expect(
        yield* client.call({
          environmentId: box.environmentId,
          tool: "t3_thread_read",
          arguments: {},
          limits: { runtimeMode: "approval-required", interactionMode: "plan" },
          success: Result,
        }),
      ).toEqual({ modes: "approval-required/plan" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("does not follow redirects on credentialed MCP requests", () =>
  Effect.gen(function* () {
    const redirectModes: Array<string | undefined> = [];
    const http = HttpClient.make((request) =>
      Effect.gen(function* () {
        const init = yield* Effect.serviceOption(FetchHttpClient.RequestInit);
        redirectModes.push(Option.getOrUndefined(init)?.redirect);
        return HttpClientResponse.fromWeb(
          request,
          new Response(null, {
            status: 307,
            headers: { location: "https://other.example/mcp" },
          }),
        );
      }),
    );
    const failed = yield* (yield* probeThrough(http)).pipe(Effect.flip);
    expect(redirectModes).toEqual(["manual"]);
    expect(failed).toMatchObject({
      code: "orchestration_error",
      message: "The linked environment refused to start an MCP session (HTTP 307).",
    });
  }),
);

it.effect("validates Peer SSE framing and cleans untrusted tool strings", () =>
  Effect.gen(function* () {
    const token = ["ghp_", "SyntheticPeerKey0123456789abcdef"].join("");
    const toolResult = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [{ type: "text", text: JSON.stringify({ modes: "re\u200bad " + token }) }],
      },
    });
    const frame =
      'data: {"jsonrpc":"2.0","method":"notifications/message"}\r\n\r\ndata: ' +
      toolResult +
      "\r\n\r\n";
    const replies = [frame, frame.replace("\r\n", "\r"), frame + "\r"];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        if (request.headers["mcp-session-id"] === undefined) {
          expect(request.body._tag).toBe("Uint8Array");
          if (request.body._tag !== "Uint8Array") throw new Error("Missing handshake");
          expect(JSON.parse(new TextDecoder().decode(request.body.body))).toMatchObject({
            params: { capabilities: {}, clientInfo: { name: "zxcz-peer" } },
          });
          return HttpClientResponse.fromWeb(
            request,
            new Response(null, {
              headers: { "mcp-session-id": "fixture-session" },
            }),
          );
        }
        if (
          request.body._tag === "Uint8Array" &&
          new TextDecoder().decode(request.body.body).includes("notifications/initialized")
        ) {
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 202 }));
        }
        return HttpClientResponse.fromWeb(
          request,
          new Response(replies.shift(), {
            headers: { "content-type": "text/event-stream; charset=utf-8" },
          }),
        );
      }),
    );
    const call = yield* makeProbeThrough(http);
    expect(yield* call()).toEqual({ modes: "read [redacted-secret]" });
    for (const _ of [0, 1]) {
      expect(yield* call().pipe(Effect.flip)).toMatchObject({
        message: "The linked environment answered in an unexpected shape.",
      });
    }
  }),
);
