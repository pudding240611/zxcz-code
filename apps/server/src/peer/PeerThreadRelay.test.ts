import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  EnvironmentId,
  EventId,
  type OrchestrationV2StoredEvent,
  OrchestrationV2ThreadStreamItem,
  type PeerLinkThreadControlError,
  type PeerLinkThreadReadError,
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_INTERRUPT_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
  PEER_LINK_THREAD_RESPOND_ROUTE,
  PEER_LINK_THREAD_SEND_ROUTE,
  PEER_LINK_THREAD_STREAM_ROUTE,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerResponse } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { TestClock } from "effect/testing";

import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LinkThreadHttp from "./linkThreadHttp.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as PeerThreadRelay from "./PeerThreadRelay.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box", {
  linkThreadStream: true,
  linkThreadControl: true,
  linkThreadControlState: true,
});
const boxThread = ThreadId.make("thread:box");
const boxLinkedThread = ThreadId.make("thread:box-linked");
const boxItem = TurnItemId.make("item:box");
const input = { environmentId: box.environmentId, threadId: boxThread };

const boxShell = { ...liveThreadShell(boxThread, { activeRunId: null }), title: "On the box" };
const boxProjection = idleThreadProjection(boxShell);

const archived = (sequence: number): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`event:${sequence}`),
    type: "thread.archived",
    threadId: boxThread,
    occurredAt: DateTime.makeUnsafe(0),
    payload: boxProjection.thread,
  },
});

/**
 * B, serving one thread to its links: `live` feeds the thread's live events, and `closed`
 * completes when B's stream of them is torn down.
 */
const serveBox = Effect.gen(function* () {
  const live = yield* Queue.unbounded<OrchestrationV2StoredEvent, Cause.Done>();
  const closed = yield* Deferred.make<void>();
  const linkedOriginSession = yield* Ref.make<string | null>(null);
  const linkedRuntimeMode = yield* Ref.make<"approval-required" | "full-access">(
    "approval-required",
  );
  const linkedRunRecords = yield* Ref.make<{
    runs: ReadonlyArray<Record<string, unknown>>;
    attempts: ReadonlyArray<Record<string, unknown>>;
    providerTurns: ReadonlyArray<Record<string, unknown>>;
    providerThreads?: ReadonlyArray<Record<string, unknown>>;
    providerSessions?: ReadonlyArray<Record<string, unknown>>;
  }>({ runs: [], attempts: [], providerTurns: [] });
  const sentMessages = yield* Ref.make<ReadonlyArray<{ threadId: ThreadId; text: string }>>([]);
  const interruptedThreads = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
  const dispatchedCommands = yield* Ref.make<ReadonlyArray<unknown>>([]);
  const failThreadRecords = yield* Ref.make(false);
  const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (threadId) =>
      Effect.gen(function* () {
        if (threadId === boxThread) return boxShell;
        if (threadId === boxLinkedThread) {
          const originSessionId = yield* Ref.get(linkedOriginSession);
          const runtimeMode = yield* Ref.get(linkedRuntimeMode);
          return {
            ...liveThreadShell(boxLinkedThread, { activeRunId: null }),
            title: "Started via link",
            runtimeMode,
            ...(originSessionId === null
              ? {}
              : {
                  linkOrigin: {
                    sessionId: originSessionId,
                    label: "Laptop",
                    access: "approval-required" as const,
                  },
                }),
          };
        }
        return null;
      }),
    getThreadRecords: () =>
      Effect.gen(function* () {
        if (yield* Ref.get(failThreadRecords)) {
          return yield* Effect.fail("projection read failed" as never);
        }
        const records = yield* Ref.get(linkedRunRecords);
        return {
          runs: records.runs,
          attempts: records.attempts,
          providerTurns: records.providerTurns,
          providerThreads: records.providerThreads ?? [],
          providerSessions: records.providerSessions ?? [],
          runtimeRequests: [
            {
              id: RuntimeRequestId.make("approval:1"),
              kind: "command",
              status: "pending",
            },
            {
              id: RuntimeRequestId.make("question:1"),
              kind: "user_input",
              status: "pending",
            },
          ],
        } as never;
      }),
    ensureLegacyTranscript: () => Effect.void,
    getThreadSnapshotWindow: () =>
      Effect.succeed({ snapshotSequence: 7, projection: boxProjection } as never),
    streamStoredEventsFrom: () =>
      Stream.fromQueue(live).pipe(Stream.ensuring(Deferred.succeed(closed, undefined))),
    getThreadHistoryPage: (_threadId, cursor) =>
      Effect.succeed({ snapshotSequence: 7, items: [], hasMoreHistory: false, nextCursor: cursor }),
    getTurnItem: () => Effect.succeed({ item: null }),
    sendToThread: (sendInput) =>
      Ref.update(sentMessages, (prev) => [
        ...prev,
        { threadId: sendInput.threadId, text: sendInput.text },
      ]).pipe(
        Effect.as({
          dispatch: { sequence: 11 },
          projection: boxProjection,
          message: { id: sendInput.messageId },
          run: { id: RunId.make("run:relayed-1") },
          turnItem: null,
          delivery: "started" as const,
        } as never),
      ),
    interruptThread: (interruptInput) =>
      Ref.update(interruptedThreads, (prev) => [...prev, interruptInput.threadId]).pipe(
        Effect.as({
          type: "interrupt_requested" as const,
          run: { id: RunId.make("run:relayed-1") },
          dispatch: { sequence: 12 },
        } as never),
      ),
    dispatch: (command) =>
      Ref.update(dispatchedCommands, (prev) => [...prev, command]).pipe(
        Effect.as({ sequence: 13 } as never),
      ),
  });
  const peer = yield* servePeer(box, Layer.empty, LinkThreadHttp.layer).pipe(
    Effect.provide(
      Layer.merge(threads, Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({})),
    ),
  );
  return {
    ...peer,
    live,
    closed,
    linkedOriginSession,
    linkedRuntimeMode,
    linkedRunRecords,
    sentMessages,
    interruptedThreads,
    dispatchedCommands,
    failThreadRecords,
  };
});

/** A, holding the link and relaying B's threads to its own clients. */
const makeLaptop = Effect.gen(function* () {
  const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
  const answered = yield* Queue.unbounded<number>();
  const relay = yield* PeerThreadRelay.layer.pipe(
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provide(
      Layer.effect(
        HttpClient.HttpClient,
        Effect.map(
          HttpClient.HttpClient,
          HttpClient.tap((response) => Queue.offer(answered, response.status)),
        ),
      ).pipe(Layer.provide(FetchHttpClient.layer)),
    ),
    Layer.build,
  );
  return {
    links: Context.get(linking, PeerLinks.PeerLinks),
    settings: Context.get(linking, ServerSettings.ServerSettingsService),
    relay: Context.get(relay, PeerThreadRelay.PeerThreadRelay),
    /** The status of each answer the relay got, once its headers arrived. */
    answered,
  };
});

const encodeStreamItem = Schema.encodeSync(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem)),
);

it.effect("relays a linked thread's snapshot and live items, and stops when the client does", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "read-only");

      const received = yield* Queue.unbounded<unknown>();
      const subscription = yield* a.relay.subscribe(input).pipe(
        Stream.runForEach((item) => Queue.offer(received, item)),
        Effect.forkScoped,
      );
      expect(yield* Queue.take(received)).toMatchObject({
        kind: "snapshot",
        snapshotSequence: 7,
        projection: { thread: { id: boxThread, title: "On the box" } },
      });
      yield* Queue.offer(b.live, archived(8));
      expect(yield* Queue.take(received)).toMatchObject({
        kind: "event",
        sequence: 8,
        event: { type: "thread.archived", threadId: boxThread },
      });

      // The client unsubscribing ends B's stream, not only A's relay of it.
      yield* Fiber.interrupt(subscription);
      yield* Deferred.await(b.closed);

      expect(yield* a.relay.historyPage({ ...input, cursor: "cursor-1" })).toMatchObject({
        hasMoreHistory: false,
        nextCursor: "cursor-1",
      });
      expect(yield* a.relay.item({ ...input, itemId: boxItem })).toEqual({ item: null });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("tells the client when the linked environment closes the stream", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b);
      const ended = yield* a.relay
        .subscribe(input)
        .pipe(Stream.runDrain, Effect.flip, Effect.forkScoped);
      yield* Queue.end(b.live);
      expect(yield* Fiber.join(ended)).toMatchObject({ reason: "unreachable", label: "Box" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("serves a thread only to a link's own session", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b);
      const linkBearer = `Bearer ${(yield* a.links.resolve(box.environmentId)).token}`;
      const agent = yield* b.auth.issueMcpClientSession({
        label: "ChatGPT",
        access: "full-access",
        peerLink: false,
        client: { deviceType: "bot" },
      });
      const http = yield* HttpClient.HttpClient;
      const statusOf = (headers: Record<string, string>) =>
        http
          .execute(
            HttpClientRequest.get(
              `${b.url}${PEER_LINK_THREAD_STREAM_ROUTE}?thread=${encodeURIComponent(boxThread)}`,
            ).pipe(HttpClientRequest.setHeaders(headers)),
          )
          .pipe(Effect.map((response) => response.status));

      expect(yield* statusOf({})).toBe(401);
      // An outside agent's session reads through `/mcp`, never here.
      expect(yield* statusOf({ authorization: `Bearer ${agent.token}` })).toBe(403);
      // A browser page never holds a link's token, so no page's request is served.
      expect(yield* statusOf({ authorization: linkBearer, origin: "https://app.t3.codes" })).toBe(
        403,
      );
      yield* b.settings.updateSettings({ linkedEnvironmentsEnabled: false });
      expect(yield* statusOf({ authorization: linkBearer })).toBe(403);
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, FetchHttpClient.layer))),
);

it.effect("tells a client why a linked environment's thread cannot be read", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b);
      const session = (yield* b.linkedSessions)[0]!.sessionId;
      const reasonOf = (target: Partial<typeof input> = {}) =>
        a.relay.subscribe({ ...input, ...target }).pipe(
          Stream.runHead,
          Effect.flip,
          Effect.map(({ reason, label }: PeerLinkThreadReadError) => ({ reason, label })),
        );

      expect(yield* reasonOf({ threadId: ThreadId.make("thread:box-gone") })).toEqual({
        reason: "thread_not_found",
        label: "Box",
      });

      yield* Ref.set(b.bearers, []);
      expect(
        yield* reasonOf({ environmentId: EnvironmentId.make("environment-elsewhere") }),
      ).toEqual({ reason: "unknown_link", label: null });
      yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: false });
      expect(yield* reasonOf()).toEqual({ reason: "disabled", label: null });
      yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: true });
      // A box from before it served threads to links is never asked for one.
      yield* Ref.set(b.descriptor, descriptorOf("environment-box", "Box"));
      expect(yield* reasonOf()).toEqual({ reason: "incompatible", label: "Box" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      yield* Ref.set(b.descriptor, box);

      yield* b.auth.revokeSession(session);
      expect(yield* reasonOf()).toEqual({ reason: "rejected", label: "Box" });

      yield* Ref.set(b.bearers, []);
      yield* TestClock.adjust(Duration.days(31));
      expect(yield* reasonOf()).toEqual({ reason: "expired", label: "Box" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("leaves out what a newer linked environment sends that this one cannot pass on", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const frames = [
        encodeStreamItem({ kind: "snapshot", snapshotSequence: 7, projection: boxProjection }),
        // An event type added after this version, which its schema reads but never writes.
        JSON.stringify({ kind: "event", sequence: 8, event: { type: "thread.teleported" } }),
        encodeStreamItem({ kind: "event", ...archived(9) }),
      ];
      const b = yield* servePeer(
        box,
        Layer.empty,
        HttpRouter.add(
          "GET",
          PEER_LINK_THREAD_STREAM_ROUTE,
          Effect.succeed(
            HttpServerResponse.stream(
              Stream.fromIterable(frames).pipe(
                Stream.map((frame) => `data: ${frame}\n\n`),
                Stream.concat(Stream.never),
                Stream.encodeText,
              ),
              { contentType: "text/event-stream" },
            ),
          ),
        ),
      );
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b);

      const relayed = yield* a.relay.subscribe(input).pipe(Stream.take(2), Stream.runCollect);
      expect(relayed.map((item) => [item.kind, "sequence" in item ? item.sequence : null])).toEqual(
        [
          ["snapshot", null],
          ["event", 9],
        ],
      );
      // Each one goes on to this environment's client in the same encoding.
      expect(relayed.map((item) => encodeStreamItem(item))).toHaveLength(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("gives up on an answer whose body never arrives", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const stalled = (status: number) =>
        Effect.succeed(
          HttpServerResponse.stream(
            Stream.make("{").pipe(Stream.concat(Stream.never), Stream.encodeText),
            { status, contentType: "application/json" },
          ),
        );
      const b = yield* servePeer(
        box,
        Layer.empty,
        Layer.mergeAll(
          HttpRouter.add("GET", PEER_LINK_THREAD_ITEM_ROUTE, stalled(200)),
          HttpRouter.add("GET", PEER_LINK_THREAD_HISTORY_ROUTE, stalled(403)),
        ),
      );
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b);

      const item = yield* a.relay
        .item({ ...input, itemId: boxItem })
        .pipe(Effect.flip, Effect.forkScoped);
      expect(yield* Queue.take(a.answered)).toBe(200);
      yield* TestClock.adjust(Duration.seconds(10));
      expect(yield* Fiber.join(item)).toMatchObject({ reason: "unreachable", label: "Box" });

      // A refusal is known by its status, so its body is not waited for either.
      const page = yield* a.relay
        .historyPage({ ...input, cursor: "cursor-1" })
        .pipe(Effect.flip, Effect.forkScoped);
      expect(yield* Queue.take(a.answered)).toBe(403);
      yield* TestClock.adjust(Duration.seconds(10));
      expect(yield* Fiber.join(page)).toMatchObject({ reason: "rejected", label: "Box" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("relays send, interrupt, and pending request responses over a full-access link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "full-access");

      const sent = yield* a.relay.send({
        ...input,
        message: "Run the unit tests",
        clientRequestId: "req-1",
      });
      expect(sent.delivery).toBe("started");
      expect(sent.runId).toBe(RunId.make("run:relayed-1"));
      expect(yield* Ref.get(b.sentMessages)).toEqual([
        { threadId: boxThread, text: "Run the unit tests" },
      ]);

      const interrupted = yield* a.relay.interrupt(input);
      expect(interrupted).toEqual({ status: "interrupt_requested" });
      expect(yield* Ref.get(b.interruptedThreads)).toEqual([boxThread]);

      const responded = yield* a.relay.respond({
        ...input,
        requestId: RuntimeRequestId.make("approval:1"),
        decision: "accept",
      });
      expect(responded).toEqual({ sequence: 13 });
      expect(yield* Ref.get(b.dispatchedCommands)).toMatchObject([
        {
          type: "runtime-request.respond",
          threadId: boxThread,
          requestId: RuntimeRequestId.make("approval:1"),
          decision: "accept",
        },
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "refuses thread control on read-only links and fences non-full-access links by linkOrigin",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveBox;
        const a = yield* makeLaptop;
        const controlReason = <A>(effect: Effect.Effect<A, PeerLinkThreadControlError>) =>
          effect.pipe(
            Effect.flip,
            Effect.map(({ reason, label }) => ({ reason, label })),
          );

        // Read-only link is refused both on hub and directly at the peer HTTP route.
        yield* linkTo(a.links, b, "read-only");
        expect(yield* controlReason(a.relay.send({ ...input, message: "Blocked" }))).toEqual({
          reason: "read_only",
          label: "Box",
        });
        const readOnlyBearer = `Bearer ${(yield* a.links.resolve(box.environmentId)).token}`;
        const http = yield* HttpClient.HttpClient;
        const directStatus = yield* http
          .execute(
            HttpClientRequest.post(`${b.url}${PEER_LINK_THREAD_SEND_ROUTE}`).pipe(
              HttpClientRequest.setHeaders({ authorization: readOnlyBearer }),
              HttpClientRequest.bodyJsonUnsafe({ threadId: boxThread, message: "Direct attempt" }),
            ),
          )
          .pipe(Effect.map((response) => response.status));
        expect(directStatus).toBe(403);
        yield* a.links.unlink(box.environmentId);

        // Approval-required (non-full-access) link is fenced: refuses local user threads, allows its own.
        yield* linkTo(a.links, b, "approval-required");
        const supervisedSession = (yield* b.linkedSessions).at(-1)!.sessionId;
        yield* Ref.set(b.linkedOriginSession, supervisedSession);

        // Upfront controlState reports exact availability across user-owned, linked, raised-mode, and full-access links.
        expect(yield* a.relay.controlState(input)).toEqual({
          canSend: false,
          canInterrupt: false,
          canApprove: false,
          canAnswerQuestions: false,
          reason: "fenced",
          label: "Box",
        });
        expect(
          yield* a.relay.controlState({
            environmentId: box.environmentId,
            threadId: boxLinkedThread,
          }),
        ).toEqual({
          canSend: true,
          canInterrupt: true,
          canApprove: false,
          canAnswerQuestions: true,
          reason: null,
          label: "Box",
        });

        expect(yield* controlReason(a.relay.send({ ...input, message: "User thread" }))).toEqual({
          reason: "fenced",
          label: "Box",
        });
        expect(yield* controlReason(a.relay.interrupt(input))).toEqual({
          reason: "fenced",
          label: "Box",
        });

        const allowed = yield* a.relay.send({
          environmentId: box.environmentId,
          threadId: boxLinkedThread,
          message: "Continue linked task",
        });
        expect(allowed.delivery).toBe("started");
        expect(yield* Ref.get(b.sentMessages)).toEqual([
          { threadId: boxLinkedThread, text: "Continue linked task" },
        ]);

        // Supervised link can answer user-input questions, but must NOT self-approve permission prompts.
        expect(
          yield* controlReason(
            a.relay.respond({
              environmentId: box.environmentId,
              threadId: boxLinkedThread,
              requestId: RuntimeRequestId.make("approval:1"),
              decision: "acceptAlways",
            }),
          ),
        ).toEqual({ reason: "fenced", label: "Box" });
        const answeredQuestion = yield* a.relay.respond({
          environmentId: box.environmentId,
          threadId: boxLinkedThread,
          requestId: RuntimeRequestId.make("question:1"),
          answers: { q1: "Yes" },
        });
        expect(answeredQuestion).toEqual({ sequence: 13 });

        // Provider sign-out prompt (`/logout`) is refused on both hub and receiving peer HTTP route.
        expect(
          yield* controlReason(
            a.relay.send({
              environmentId: box.environmentId,
              threadId: boxLinkedThread,
              message: "/logout",
            }),
          ),
        ).toEqual({ reason: "rejected", label: null });
        const supervisedBearer = `Bearer ${(yield* a.links.resolve(box.environmentId)).token}`;
        const directLogoutStatus = yield* http
          .execute(
            HttpClientRequest.post(`${b.url}${PEER_LINK_THREAD_SEND_ROUTE}`).pipe(
              HttpClientRequest.setHeaders({ authorization: supervisedBearer }),
              HttpClientRequest.bodyJsonUnsafe({ threadId: boxLinkedThread, message: "/logout" }),
            ),
          )
          .pipe(Effect.map((response) => response.status));
        expect(directLogoutStatus).toBe(403);

        // If a local user raises the linked thread above the link's mode ceiling, control is refused.
        yield* Ref.set(b.linkedRuntimeMode, "full-access");
        expect(
          yield* a.relay.controlState({
            environmentId: box.environmentId,
            threadId: boxLinkedThread,
          }),
        ).toEqual({
          canSend: false,
          canInterrupt: false,
          canApprove: false,
          canAnswerQuestions: false,
          reason: "mode_limited",
          label: "Box",
        });
        expect(
          yield* controlReason(
            a.relay.send({
              environmentId: box.environmentId,
              threadId: boxLinkedThread,
              message: "After mode elevation",
            }),
          ),
        ).toEqual({ reason: "fenced", label: "Box" });
        yield* Ref.set(b.linkedRuntimeMode, "approval-required");

        // Starting runs without startedModes and waiting runs with ended turns still queue sends cleanly.
        yield* Ref.set(b.linkedRunRecords, {
          runs: [{ id: "run:starting", status: "starting", activeAttemptId: "attempt:starting" }],
          attempts: [{ id: "attempt:starting", status: "starting" }],
          providerTurns: [],
        });
        expect(
          yield* a.relay.controlState({
            environmentId: box.environmentId,
            threadId: boxLinkedThread,
          }),
        ).toMatchObject({ canSend: true, canInterrupt: true, reason: null });

        yield* Ref.set(b.linkedRunRecords, {
          runs: [{ id: "run:waiting", status: "waiting", activeAttemptId: "attempt:waiting" }],
          attempts: [
            {
              id: "attempt:waiting",
              status: "running",
              startedModes: { runtimeMode: "full-access", interactionMode: "default" },
            },
          ],
          providerTurns: [{ runAttemptId: "attempt:waiting", status: "completed" }],
        });
        expect(
          yield* a.relay.controlState({
            environmentId: box.environmentId,
            threadId: boxLinkedThread,
          }),
        ).toMatchObject({ canSend: true, canInterrupt: true, reason: null });

        // A live running provider turn above the link ceiling blocks Send only when automatic sends steer into it.
        yield* Ref.set(b.linkedRunRecords, {
          runs: [
            {
              id: "run:live",
              status: "running",
              activeAttemptId: "attempt:live",
              providerThreadId: "pt:steer",
            },
          ],
          attempts: [
            {
              id: "attempt:live",
              status: "running",
              startedModes: { runtimeMode: "full-access", interactionMode: "default" },
            },
          ],
          providerTurns: [{ runAttemptId: "attempt:live", status: "running" }],
          providerThreads: [{ id: "pt:steer", providerSessionId: "ps:steer" }],
          providerSessions: [
            { id: "ps:steer", capabilities: { turns: { supportsActiveSteering: true } } },
          ],
        });
        expect(
          yield* a.relay.controlState({
            environmentId: box.environmentId,
            threadId: boxLinkedThread,
          }),
        ).toEqual({
          canSend: false,
          canInterrupt: true,
          canApprove: false,
          canAnswerQuestions: false,
          reason: "mode_limited",
          label: "Box",
        });

        // For providers without active steering (e.g. ACP with queued messages), Send still queues behind the turn.
        yield* Ref.set(b.linkedRunRecords, {
          runs: [
            {
              id: "run:acp",
              status: "running",
              activeAttemptId: "attempt:acp",
              providerThreadId: "pt:acp",
            },
          ],
          attempts: [
            {
              id: "attempt:acp",
              status: "running",
              startedModes: { runtimeMode: "full-access", interactionMode: "default" },
            },
          ],
          providerTurns: [{ runAttemptId: "attempt:acp", status: "running" }],
          providerThreads: [{ id: "pt:acp", providerSessionId: "ps:acp" }],
          providerSessions: [
            {
              id: "ps:acp",
              capabilities: {
                turns: { supportsActiveSteering: false, supportsQueuedMessages: true },
              },
            },
          ],
        });
        expect(
          yield* a.relay.controlState({
            environmentId: box.environmentId,
            threadId: boxLinkedThread,
          }),
        ).toEqual({
          canSend: true,
          canInterrupt: true,
          canApprove: false,
          canAnswerQuestions: false,
          reason: null,
          label: "Box",
        });
        yield* Ref.set(b.linkedRunRecords, { runs: [], attempts: [], providerTurns: [] });

        // Full-access link allows both sending and approvals upfront.
        yield* linkTo(a.links, b, "full-access");
        expect(yield* a.relay.controlState(input)).toEqual({
          canSend: true,
          canInterrupt: true,
          canApprove: true,
          canAnswerQuestions: true,
          reason: null,
          label: "Box",
        });

        // Read-only link short-circuits locally without contacting the peer.
        yield* linkTo(a.links, b, "read-only");
        yield* Ref.set(b.bearers, []);
        expect(yield* a.relay.controlState(input)).toEqual({
          canSend: false,
          canInterrupt: false,
          canApprove: false,
          canAnswerQuestions: false,
          reason: "read_only",
          label: "Box",
        });
        expect(yield* Ref.get(b.bearers)).toEqual([]);

        // Older peer advertising linkThreadControl without linkThreadControlState skips probing /control
        // (avoiding SPA HTML 200 fallbacks) and derives availability from the link's access level.
        yield* linkTo(a.links, b, "approval-required");
        yield* Ref.set(b.bearers, []);
        yield* Ref.set(
          b.descriptor,
          descriptorOf("environment-box", "Box", {
            linkThreadStream: true,
            linkThreadControl: true,
          }),
        );
        expect(
          yield* a.relay.controlState({
            environmentId: box.environmentId,
            threadId: boxLinkedThread,
          }),
        ).toEqual({
          canSend: true,
          canInterrupt: true,
          canApprove: false,
          canAnswerQuestions: true,
          reason: null,
          label: "Box",
        });
        expect(yield* Ref.get(b.bearers)).toEqual([]);

        // Older peer without linkThreadControl fails fast without sending a request.
        yield* linkTo(a.links, b, "approval-required");
        yield* Ref.set(b.bearers, []);
        yield* Ref.set(
          b.descriptor,
          descriptorOf("environment-box", "Box", { linkThreadStream: true }),
        );
        expect(
          yield* a.relay.controlState({
            environmentId: box.environmentId,
            threadId: boxLinkedThread,
          }),
        ).toEqual({
          canSend: false,
          canInterrupt: false,
          canApprove: false,
          canAnswerQuestions: false,
          reason: "incompatible",
          label: "Box",
        });
        expect(
          yield* controlReason(
            a.relay.send({
              environmentId: box.environmentId,
              threadId: boxLinkedThread,
              message: "Older peer",
            }),
          ),
        ).toEqual({ reason: "incompatible", label: "Box" });
        expect(yield* Ref.get(b.bearers)).toEqual([]);
      }),
    ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, FetchHttpClient.layer))),
);

it.effect(
  "authenticates before parsing bodies, caps oversized/chunked control payloads, fails closed on respond record reads, and blocks redirects",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveBox;
        const a = yield* makeLaptop;
        const http = yield* HttpClient.HttpClient;
        yield* linkTo(a.links, b, "full-access");
        const { token } = yield* a.links.resolve(box.environmentId);

        // Unauthenticated requests with malformed or oversized JSON get 401 before body parsing.
        for (const route of [
          PEER_LINK_THREAD_SEND_ROUTE,
          PEER_LINK_THREAD_INTERRUPT_ROUTE,
          PEER_LINK_THREAD_RESPOND_ROUTE,
        ]) {
          const unauth = yield* http.execute(
            HttpClientRequest.post(`${b.url}${route}`).pipe(
              HttpClientRequest.bodyText("not-json", "application/json"),
            ),
          );
          expect(unauth.status, route).toBe(401);
        }

        // Authenticated oversized body (Content-Length) and chunked stream (> 1 MiB) get 413.
        const hugeMessage = "x".repeat(1024 * 1024 + 64);
        const hugePayload = JSON.stringify({ threadId: boxThread, message: hugeMessage });
        const fixedTooLarge = yield* http.execute(
          HttpClientRequest.post(`${b.url}${PEER_LINK_THREAD_SEND_ROUTE}`).pipe(
            HttpClientRequest.setHeaders({ authorization: `Bearer ${token}` }),
            HttpClientRequest.bodyText(hugePayload, "application/json"),
          ),
        );
        expect(fixedTooLarge.status).toBe(413);
        expect(yield* fixedTooLarge.json).toEqual({ error: "body_too_large" });

        const hugeBytes = new TextEncoder().encode(hugePayload);
        const midpoint = Math.floor(hugeBytes.byteLength / 2);
        const chunkedResponse = yield* http.execute(
          HttpClientRequest.post(`${b.url}${PEER_LINK_THREAD_SEND_ROUTE}`).pipe(
            HttpClientRequest.setHeaders({ authorization: `Bearer ${token}` }),
            HttpClientRequest.bodyStream(
              Stream.fromIterable([hugeBytes.subarray(0, midpoint), hugeBytes.subarray(midpoint)]),
              { contentType: "application/json" },
            ),
          ),
        );
        expect(chunkedResponse.status).toBe(413);
        expect(yield* chunkedResponse.json).toEqual({
          error: "body_too_large",
        });

        // Relay maps 413 to invalid_request without tainting the link as unreachable.
        const tooLargeError = yield* a.relay
          .send({
            environmentId: box.environmentId,
            threadId: boxThread,
            message: hugeMessage,
          })
          .pipe(Effect.flip);
        expect({ reason: tooLargeError.reason, label: tooLargeError.label }).toEqual({
          reason: "invalid_request",
          label: "Box",
        });

        // Projection read failure on respond fails closed and never dispatches runtime-request.respond.
        yield* Ref.set(b.dispatchedCommands, []);
        yield* Ref.set(b.failThreadRecords, true);
        const respondFailed = yield* http.execute(
          HttpClientRequest.post(`${b.url}${PEER_LINK_THREAD_RESPOND_ROUTE}`).pipe(
            HttpClientRequest.setHeaders({ authorization: `Bearer ${token}` }),
            HttpClientRequest.bodyJsonUnsafe({
              threadId: boxThread,
              requestId: RuntimeRequestId.make("approval:1"),
              decision: "accept",
            }),
          ),
        );
        expect(respondFailed.status).toBe(500);
        expect(yield* respondFailed.json).toEqual({ error: "thread_control_failed" });
        expect(yield* Ref.get(b.dispatchedCommands)).toEqual([]);
        yield* Ref.set(b.failThreadRecords, false);

        // PeerThreadRelay never follows 307 redirects with the peer bearer token.
        const redirectModes: Array<string | undefined> = [];
        const redirectRelayLayer = PeerThreadRelay.layer.pipe(
          Layer.provide(Layer.succeed(PeerLinks.PeerLinks, a.links)),
          Layer.provide(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.gen(function* () {
                  const init = yield* Effect.serviceOption(FetchHttpClient.RequestInit);
                  redirectModes.push(init._tag === "Some" ? init.value.redirect : undefined);
                  return HttpClientResponse.fromWeb(
                    request,
                    new Response(null, {
                      status: 307,
                      headers: { location: "https://other.example/stolen" },
                    }),
                  );
                }),
              ),
            ),
          ),
        );
        const redirectRelay = Context.get(
          yield* Layer.build(redirectRelayLayer),
          PeerThreadRelay.PeerThreadRelay,
        );
        const redirectError = yield* redirectRelay
          .send({
            environmentId: box.environmentId,
            threadId: boxThread,
            message: "do not follow",
          })
          .pipe(Effect.flip);
        expect({ reason: redirectError.reason, label: redirectError.label }).toEqual({
          reason: "unreachable",
          label: "Box",
        });
        expect(redirectModes).toEqual(["manual"]);

        // A peer session revoked or disabled mid-upload is rechecked before dispatching.
        yield* Ref.set(b.sentMessages, []);
        const releaseUpload = yield* Deferred.make<void>();
        const uploadStarted = yield* Deferred.make<void>();
        const uploadBytes = new TextEncoder().encode(
          JSON.stringify({ threadId: boxThread, message: "revoked mid-upload" }),
        );
        const splitAt = Math.floor(uploadBytes.byteLength / 2);
        const pausedStream = Stream.concat(
          Stream.fromEffect(
            Deferred.succeed(uploadStarted, undefined).pipe(
              Effect.as(uploadBytes.subarray(0, splitAt)),
            ),
          ),
          Stream.fromEffect(
            Deferred.await(releaseUpload).pipe(Effect.as(uploadBytes.subarray(splitAt))),
          ),
        );
        const inFlight = yield* Effect.forkScoped(
          http.execute(
            HttpClientRequest.post(`${b.url}${PEER_LINK_THREAD_SEND_ROUTE}`).pipe(
              HttpClientRequest.setHeaders({ authorization: `Bearer ${token}` }),
              HttpClientRequest.bodyStream(pausedStream, { contentType: "application/json" }),
            ),
          ),
        );
        yield* Deferred.await(uploadStarted);
        const activeSession = (yield* b.linkedSessions)[0]!;
        yield* b.auth.revokeSession(activeSession.sessionId);
        yield* Deferred.succeed(releaseUpload, undefined);
        const revokedResponse = yield* Fiber.join(inFlight);
        expect(revokedResponse.status).toBe(401);
        expect(yield* Ref.get(b.sentMessages)).toEqual([]);
      }),
    ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, FetchHttpClient.layer))),
);
