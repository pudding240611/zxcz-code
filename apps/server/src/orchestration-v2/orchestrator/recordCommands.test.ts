import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  OrchestrationV2DomainEvent,
  OrchestrationV2InternalCommand,
  OrchestrationV2Notification,
  OrchestrationV2TurnItem,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";

import { DelegatedStopScope } from "../DispatchModeLimit.ts";
import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";
import { OrchestratorDispatchError } from "./errors.ts";
import { askedForLinkedMachine, createRecordCommandHandlers } from "./recordCommands.ts";
import {
  TEST_NOW,
  makeTestEmit,
  makeTestProjection,
  makeTestRun,
  makeTestThread,
  pickProjectionRecords,
  testIdAllocator,
} from "./testFixtures.ts";

type LinkRequestCard = Extract<OrchestrationV2TurnItem, { readonly type: "link_request" }>;
type LinkRequestCommand = Extract<
  OrchestrationV2InternalCommand,
  { readonly type: "link_request.record" }
>;
type SecretRequestCard = Extract<OrchestrationV2TurnItem, { readonly type: "secret_request" }>;
type FeedbackRequestCard = Extract<OrchestrationV2TurnItem, { readonly type: "feedback_request" }>;

const makeCard = (overrides: Partial<LinkRequestCard> = {}): LinkRequestCard => ({
  id: "item-link-1" as TurnItemId,
  threadId: "thread-1" as ThreadId,
  runId: "run-1" as RunId,
  nodeId: "node-1" as NodeId,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "waiting",
  title: "Link an environment",
  startedAt: TEST_NOW,
  completedAt: null,
  updatedAt: TEST_NOW,
  type: "link_request",
  reason: "need remote access",
  requestedAccess: "auto",
  linkStatus: "pending",
  ...overrides,
});

const makeCommand = (overrides: Partial<LinkRequestCommand> = {}): LinkRequestCommand => ({
  type: "link_request.record",
  commandId: "cmd-link-1" as CommandId,
  threadId: "thread-1" as ThreadId,
  runId: "run-1" as RunId,
  nodeId: "node-1" as NodeId,
  turnItemId: "item-link-1" as TurnItemId,
  reason: "need remote access",
  requestedAccess: "auto",
  linkStatus: "linked",
  ...overrides,
});

const makeSecretCard = (overrides: Partial<SecretRequestCard> = {}): SecretRequestCard => ({
  id: "item-secret-1" as TurnItemId,
  threadId: "thread-1" as ThreadId,
  runId: "run-1" as RunId,
  nodeId: "node-1" as NodeId,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: "API key",
  startedAt: TEST_NOW,
  completedAt: TEST_NOW,
  updatedAt: TEST_NOW,
  type: "secret_request",
  label: "API key",
  reason: "needed",
  secretStatus: "saved",
  ...overrides,
});

const makeFeedbackCard = (overrides: Partial<FeedbackRequestCard> = {}): FeedbackRequestCard => ({
  id: "item-fb-1" as TurnItemId,
  threadId: "thread-1" as ThreadId,
  runId: "run-1" as RunId,
  nodeId: "node-1" as NodeId,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: "Feedback for the configured feedback endpoint",
  startedAt: TEST_NOW,
  completedAt: TEST_NOW,
  updatedAt: TEST_NOW,
  type: "feedback_request",
  preview: {
    kind: "bug",
    subject: "initial",
    expected: "expected",
    actual: "actual",
    workaround: "",
    trace: null,
  },
  feedbackStatus: "sent",
  ...overrides,
});

describe("orchestrator/recordCommands", () => {
  it("matches link request cards by access, environmentId, url, or normalized hint", () => {
    expect(
      askedForLinkedMachine(
        makeCard({ requestedAccess: "auto", environmentId: "env-1" as EnvironmentId }),
        makeCommand({
          requestedAccess: "read-only",
          linkedEnvironmentId: "env-1" as EnvironmentId,
        }),
      ),
    ).toBe(false);

    expect(
      askedForLinkedMachine(
        makeCard({ environmentId: "env-1" as EnvironmentId }),
        makeCommand({ linkedEnvironmentId: "env-1" as EnvironmentId }),
      ),
    ).toBe(true);

    expect(
      askedForLinkedMachine(
        makeCard({ url: "https://vps.example.com" }),
        makeCommand({ url: "https://vps.example.com" }),
      ),
    ).toBe(true);

    expect(
      askedForLinkedMachine(
        makeCard({ hint: "  My VPS  " }),
        makeCommand({ hint: "my vps", linkedLabel: "MY VPS" }),
      ),
    ).toBe(true);

    expect(
      askedForLinkedMachine(
        makeCard({ hint: "   " }),
        makeCommand({ hint: "   ", linkedLabel: "   " }),
      ),
    ).toBe(false);
  });

  it.effect(
    "short-circuits duplicate feedback_request.record on terminal cards with zero events",
    () =>
      Effect.gen(function* () {
        const projection = makeTestProjection({
          runs: [makeTestRun({ status: "running" })],
          turnItems: [makeFeedbackCard({ feedbackStatus: "sent" })],
        });

        const handlers = createRecordCommandHandlers({
          projectionStore: {
            getThreadRecords: (_threadId, fields) =>
              Effect.succeed(pickProjectionRecords(projection, fields)),
            getRunCardRecords: () => Effect.die("getRunCardRecords not used"),
          },
          idAllocator: testIdAllocator,
          emit: (events) => makeTestEmit(events),
          nextTurnItemOrdinal: () => Effect.succeed(2),
          providerTurnForRun: () => undefined,
          stopReachedRun: () => Effect.succeed(false),
          dispatchMessage: () => Effect.void,
        });

        const events = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
        yield* handlers.dispatchFeedbackRequestRecord(
          {
            type: "feedback_request.record",
            commandId: "cmd-fb-dup" as CommandId,
            threadId: "thread-1" as ThreadId,
            runId: "run-1" as RunId,
            nodeId: "node-1" as NodeId,
            turnItemId: "item-fb-1" as TurnItemId,
            preview: {
              kind: "bug",
              subject: "duplicate",
              expected: "expected",
              actual: "actual",
              workaround: "",
              trace: null,
            },
            feedbackStatus: "cancelled",
          },
          events,
        );
        expect(yield* Ref.get(events)).toEqual([]);
      }),
  );

  it.effect(
    "does not re-wake agent, unsnooze thread, or queue effects when answering terminal link/secret cards",
    () =>
      Effect.gen(function* () {
        const snoozedThread = makeTestThread({
          snoozedUntil: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
        });
        const run = makeTestRun({ status: "completed" });
        const terminalLink = makeCard({
          id: "item-link-1" as TurnItemId,
          status: "completed",
          linkStatus: "linked",
          completedAt: TEST_NOW,
        });
        const terminalSecret = makeSecretCard();

        const linkProjection = makeTestProjection({
          thread: snoozedThread,
          runs: [run],
          turnItems: [terminalLink],
        });
        const secretProjection = makeTestProjection({
          thread: snoozedThread,
          runs: [run],
          turnItems: [terminalSecret],
        });

        let wakeCalls = 0;
        const handlers = createRecordCommandHandlers({
          projectionStore: {
            getRunCardRecords: (_threadId, _runId, _nodeId, type) =>
              Effect.succeed(type === "link_request" ? linkProjection : secretProjection),
            getThreadRecords: (_threadId, fields) =>
              Effect.succeed(pickProjectionRecords(linkProjection, fields)),
          },
          idAllocator: testIdAllocator,
          emit: (events) => makeTestEmit(events),
          nextTurnItemOrdinal: () => Effect.succeed(2),
          providerTurnForRun: () => undefined,
          stopReachedRun: () => Effect.succeed(false),
          dispatchMessage: () =>
            Effect.sync(() => {
              wakeCalls += 1;
            }),
        });

        const linkEvents = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
        const linkEffects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
        const wakeNotification = {
          source: { kind: "monitor" },
          outcome: "completed",
          summary: "Linked",
        } satisfies OrchestrationV2Notification;

        yield* handlers.dispatchLinkRequestRecord(
          makeCommand({
            linkStatus: "linked",
            wake: {
              messageId: "msg-wake-dup" as MessageId,
              text: "Should not wake again",
              notification: wakeNotification,
            },
          }),
          linkEvents,
          linkEffects,
        );

        expect(wakeCalls).toBe(0);
        expect(yield* Ref.get(linkEffects)).toEqual([]);
        const recordedLinkEvents = yield* Ref.get(linkEvents);
        expect(recordedLinkEvents.map((event) => event.type)).toEqual(["turn-item.updated"]);
        expect(recordedLinkEvents[0]?.payload).toBe(terminalLink);

        const secretEvents = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
        yield* handlers.dispatchSecretRequestRecord(
          {
            type: "secret_request.record",
            commandId: "cmd-secret-dup" as CommandId,
            threadId: "thread-1" as ThreadId,
            runId: "run-1" as RunId,
            nodeId: "node-1" as NodeId,
            turnItemId: "item-secret-1" as TurnItemId,
            label: "API key",
            reason: "needed",
            secretStatus: "saved",
          },
          secretEvents,
        );

        const recordedSecretEvents = yield* Ref.get(secretEvents);
        expect(recordedSecretEvents.map((event) => event.type)).toEqual(["turn-item.updated"]);
        expect(recordedSecretEvents[0]?.payload).toBe(terminalSecret);
      }),
  );

  it.effect("rejects a new link request after a stop reaches a still-running run", () =>
    Effect.gen(function* () {
      const run = makeTestRun({ status: "running", queuePosition: null, startedAt: TEST_NOW });
      const projection = makeTestProjection({ runs: [run] });
      const handlers = createRecordCommandHandlers({
        projectionStore: {
          getRunCardRecords: () => Effect.succeed(projection),
          getThreadRecords: (_threadId, fields) =>
            Effect.succeed(pickProjectionRecords(projection, fields)),
        },
        idAllocator: testIdAllocator,
        emit: (events) => makeTestEmit(events),
        nextTurnItemOrdinal: () => Effect.succeed(1),
        providerTurnForRun: () => undefined,
        stopReachedRun: () => Effect.succeed(true),
        dispatchMessage: () => Effect.void,
      });
      const events = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
      const effects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);

      const result = yield* Effect.result(
        handlers.dispatchLinkRequestRecord(makeCommand({ linkStatus: "pending" }), events, effects),
      );

      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure).toBeInstanceOf(OrchestratorDispatchError);
        expect(result.failure.cause).toBe(`Run ${run.id} is not active.`);
      }
      expect(yield* Ref.get(events)).toEqual([]);
      expect(yield* Ref.get(effects)).toEqual([]);
    }),
  );

  it.effect(
    "closePendingLinkRequests closes pre-stop pending cards while preserving post-stop and excluded cards",
    () =>
      Effect.gen(function* () {
        const stopCommittedAt = DateTime.makeUnsafe("2026-01-01T00:05:00.000Z");
        const oldPending = makeCard({
          id: "item-link-old" as TurnItemId,
          runId: "run-old" as RunId,
          startedAt: DateTime.makeUnsafe("2026-01-01T00:05:00.000Z"),
        });
        const postStopPending = makeCard({
          id: "item-link-post-stop" as TurnItemId,
          runId: "run-new" as RunId,
          startedAt: DateTime.makeUnsafe("2026-01-01T00:05:01.000Z"),
        });
        const excludedPending = makeCard({
          id: "item-link-excluded" as TurnItemId,
          runId: "run-excluded" as RunId,
          startedAt: DateTime.makeUnsafe("2026-01-01T00:01:00.000Z"),
        });
        const projection = makeTestProjection({
          turnItems: [oldPending, postStopPending, excludedPending],
        });

        const handlers = createRecordCommandHandlers({
          projectionStore: {
            getThreadRecords: (_threadId, fields) =>
              Effect.succeed(pickProjectionRecords(projection, fields)),
            getRunCardRecords: () => Effect.die("getRunCardRecords not used"),
          },
          idAllocator: testIdAllocator,
          emit: (events) => makeTestEmit(events),
          nextTurnItemOrdinal: () => Effect.succeed(2),
          providerTurnForRun: () => undefined,
          stopReachedRun: () => Effect.succeed(false),
          dispatchMessage: () => Effect.void,
        });

        const closeEvents = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
        yield* handlers
          .closePendingLinkRequests({
            command: makeCommand(),
            events: closeEvents,
            threadId: "thread-1" as ThreadId,
            now: DateTime.makeUnsafe("2026-01-01T00:06:00.000Z"),
            excludedRunIds: new Set(["run-excluded" as RunId]),
          })
          .pipe(
            Effect.provideService(DelegatedStopScope, {
              stopCommittedAt,
            }),
          );

        const recorded = yield* Ref.get(closeEvents);
        expect(recorded).toHaveLength(1);
        expect(recorded[0]?.type).toBe("turn-item.updated");
        if (recorded[0]?.type === "turn-item.updated") {
          expect(recorded[0].payload.id).toBe("item-link-old");
          expect(recorded[0].payload.type).toBe("link_request");
          if (recorded[0].payload.type === "link_request") {
            expect(recorded[0].payload.linkStatus).toBe("cancelled");
          }
        }
      }),
  );
});
