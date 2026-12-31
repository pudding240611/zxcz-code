import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2InternalCommand,
  OrchestrationV2Notification,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

import { DelegatedStopScope } from "../DispatchModeLimit.ts";
import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";
import type { ProjectionStoreV2 } from "../ProjectionStore.ts";
import { askedForLinkedMachine, createRecordCommandHandlers } from "./recordCommands.ts";

type LinkRequestCard = Extract<OrchestrationV2TurnItem, { readonly type: "link_request" }>;
type LinkRequestCommand = Extract<
  OrchestrationV2InternalCommand,
  { readonly type: "link_request.record" }
>;
type SecretRequestCard = Extract<OrchestrationV2TurnItem, { readonly type: "secret_request" }>;
type FeedbackRequestCard = Extract<OrchestrationV2TurnItem, { readonly type: "feedback_request" }>;

const NOW = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const makeCard = (overrides: Partial<LinkRequestCard> = {}): LinkRequestCard =>
  ({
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
    startedAt: NOW,
    completedAt: null,
    updatedAt: NOW,
    type: "link_request",
    requestedAccess: "auto",
    linkStatus: "pending",
    ...overrides,
  }) as unknown as LinkRequestCard;

const makeCommand = (overrides: Partial<LinkRequestCommand> = {}): LinkRequestCommand =>
  ({
    type: "link_request.record",
    commandId: "cmd-link-1" as CommandId,
    threadId: "thread-1" as ThreadId,
    runId: "run-1" as RunId,
    nodeId: "node-1" as NodeId,
    turnItemId: "item-link-1" as TurnItemId,
    requestedAccess: "auto",
    linkStatus: "linked",
    ...overrides,
  }) as unknown as LinkRequestCommand;

const testEmit =
  (events: Ref.Ref<Array<OrchestrationV2DomainEvent>>) =>
  <Event extends OrchestrationV2DomainEvent>(event: Omit<Event, "id">) => {
    const withId = { ...event, id: "evt-1" } as unknown as Event;
    return Ref.update(events, (existing) => [...existing, withId]).pipe(Effect.as(withId));
  };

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
        const decidedFeedback = {
          id: "item-fb-1" as TurnItemId,
          threadId: "thread-1" as ThreadId,
          runId: "run-1" as RunId,
          nodeId: "node-1" as NodeId,
          type: "feedback_request" as const,
          feedbackStatus: "sent" as const,
        } as unknown as FeedbackRequestCard;

        const run = {
          id: "run-1" as RunId,
          rootNodeId: "node-1" as NodeId,
          providerInstanceId: "codex-1" as ProviderInstanceId,
          providerThreadId: null,
          status: "running",
        } as unknown as OrchestrationV2Run;

        const handlers = createRecordCommandHandlers({
          projectionStore: {
            getThreadRecords: () =>
              Effect.succeed({
                thread: { id: "thread-1" as ThreadId },
                runs: [run],
                nodes: [],
                turnItems: [decidedFeedback],
                attempts: [],
                providerTurns: [],
              }),
          } as unknown as typeof ProjectionStoreV2.Service,
          idAllocator: {} as unknown as typeof IdAllocator.IdAllocatorV2.Service,
          emit: (events) => testEmit(events),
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
        const snoozedThread = {
          id: "thread-1" as ThreadId,
          providerInstanceId: "codex-1" as ProviderInstanceId,
          snoozedUntil: "2026-01-02T00:00:00.000Z",
          archivedAt: null,
          deletedAt: null,
        } as unknown as OrchestrationV2AppThread;

        const run = {
          id: "run-1" as RunId,
          rootNodeId: "node-1" as NodeId,
          providerInstanceId: "codex-1" as ProviderInstanceId,
          providerThreadId: null,
          status: "completed",
        } as unknown as OrchestrationV2Run;

        const terminalLink = makeCard({
          id: "item-link-1" as TurnItemId,
          status: "completed",
          linkStatus: "linked",
          completedAt: NOW,
        });
        const terminalSecret = {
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
          startedAt: NOW,
          completedAt: NOW,
          updatedAt: NOW,
          type: "secret_request",
          label: "API key",
          reason: "needed",
          secretStatus: "saved",
        } as unknown as SecretRequestCard;

        let wakeCalls = 0;
        const handlers = createRecordCommandHandlers({
          projectionStore: {
            getRunCardRecords: (
              _threadId: ThreadId,
              _runId: RunId,
              _nodeId: NodeId,
              type: string,
            ) =>
              Effect.succeed({
                thread: snoozedThread,
                runs: [run],
                nodes: [],
                attempts: [],
                providerTurns: [],
                turnItems: type === "link_request" ? [terminalLink] : [terminalSecret],
              }),
            getThreadRecords: () =>
              Effect.succeed({
                thread: snoozedThread,
                turnItems: [
                  terminalLink,
                  makeCard({
                    id: "item-link-excluded" as TurnItemId,
                    runId: "run-excluded" as RunId,
                    startedAt: NOW,
                  }),
                ],
              }),
          } as unknown as typeof ProjectionStoreV2.Service,
          idAllocator: {} as unknown as typeof IdAllocator.IdAllocatorV2.Service,
          emit: (events) => testEmit(events),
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

        const closeEvents = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
        yield* handlers
          .closePendingLinkRequests({
            command: makeCommand(),
            events: closeEvents,
            threadId: "thread-1" as ThreadId,
            now: NOW,
            excludedRunIds: new Set(["run-excluded" as RunId]),
          })
          .pipe(Effect.provideService(DelegatedStopScope, undefined));
        expect(yield* Ref.get(closeEvents)).toEqual([]);
      }),
  );
});
