import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type {
  CommandId,
  MessageId,
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Notification,
  OrchestrationV2Run,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  ThreadPullRequestLink,
  ThreadPullRequestWatch,
} from "@t3tools/contracts";

import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";
import type { ProjectionStoreV2 } from "../ProjectionStore.ts";
import { OrchestratorDispatchError } from "./errors.ts";
import {
  createPullRequestWatchHandlers,
  currentPullRequestWatchWake,
  isStalePullRequestWatchStamp,
  isStalePullRequestWatchWake,
  monitorPullRequestStamps,
  pullRequestSnapshotEndsWatch,
  syncedPullRequestWatch,
  withPullRequestWatch,
  withUntil,
  withoutChecksAnswer,
  withoutSection,
  type MonitorPullRequestStamp,
} from "./pullRequestWatch.ts";

const NOW = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const makeWatch = (overrides: Partial<ThreadPullRequestWatch> = {}): ThreadPullRequestWatch => ({
  startedAt: "2026-01-01T00:00:00.000Z" as ThreadPullRequestWatch["startedAt"],
  headSha: "sha-1",
  failedChecks: [],
  passed: false,
  passedChecks: [],
  remarksThrough: "2026-01-01T00:00:00.000Z" as ThreadPullRequestWatch["startedAt"],
  remarkIds: [],
  conflicting: false,
  wakes: 0,
  checksPending: true,
  ...overrides,
});

const makeLink = (overrides: Partial<ThreadPullRequestLink> = {}): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "owner/repo",
  number: 42,
  url: "https://github.com/owner/repo/pull/42",
  source: "manual",
  linkedAt: "2026-01-01T00:00:00.000Z" as ThreadPullRequestLink["linkedAt"],
  snapshot: null,
  stack: null,
  ...overrides,
});

const makeStamp = (overrides: Partial<MonitorPullRequestStamp> = {}): MonitorPullRequestStamp => ({
  host: "github.com",
  repository: "owner/repo",
  number: 42,
  watchStartedAt: "2026-01-01T00:00:00.000Z" as ThreadPullRequestWatch["startedAt"],
  headSha: "sha-1",
  ...overrides,
});

const makeMessage = (
  overrides: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage => ({
  id: "msg-1" as MessageId,
  threadId: "thread-1" as ThreadId,
  runId: null,
  nodeId: null,
  role: "user",
  text: "notice",
  attachments: [],
  streaming: false,
  createdBy: "agent",
  creationSource: "server",
  createdAt: NOW,
  updatedAt: NOW,
  ...overrides,
});

const makeAppThread = (
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread =>
  ({
    id: "thread-1" as ThreadId,
    providerInstanceId: "codex-1" as ProviderInstanceId,
    creationSource: "web",
    lineage: {
      rootThreadId: "thread-1" as ThreadId,
      parentThreadId: null,
      parentRunId: null,
      parentNodeId: null,
      relationshipToParent: null,
    },
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    settledOverride: null,
    pullRequests: [],
    threadWatches: [],
    ...overrides,
  }) as unknown as OrchestrationV2AppThread;

const testEmit =
  (events: Ref.Ref<Array<OrchestrationV2DomainEvent>>) =>
  <Event extends OrchestrationV2DomainEvent>(event: Omit<Event, "id">) => {
    const withId = { ...event, id: "evt-1" } as unknown as Event;
    return Ref.update(events, (existing) => [...existing, withId]).pipe(Effect.as(withId));
  };

describe("orchestrator/pullRequestWatch", () => {
  it("moves active watch to endedWatch when cleared and preserves endedWatch", () => {
    const watch = makeWatch();
    const active = withPullRequestWatch(makeLink(), watch);
    expect(active.watch).toEqual(watch);
    expect(active.endedWatch).toBeUndefined();

    const ended = withPullRequestWatch(active, undefined);
    expect(ended.watch).toBeUndefined();
    expect(ended.endedWatch).toEqual(watch);

    const stillEnded = withPullRequestWatch(ended, undefined);
    expect(stillEnded.endedWatch).toEqual(watch);
  });

  it("preserves existing until mode and drops stale checksPending when cleared mid-flight", () => {
    const existing = makeWatch({ until: "merged", checksPending: undefined });
    const incoming = makeWatch({ headSha: "sha-2", checksPending: true });

    const synced = syncedPullRequestWatch(existing, {
      watch: incoming,
      checksPendingBefore: true,
    });
    expect(synced).toEqual({
      startedAt: incoming.startedAt,
      headSha: "sha-2",
      failedChecks: [],
      passed: false,
      passedChecks: [],
      remarksThrough: incoming.remarksThrough,
      remarkIds: [],
      conflicting: false,
      wakes: 0,
      until: "merged",
    });

    expect(syncedPullRequestWatch(existing, { watch: null })).toBeUndefined();
    expect(withUntil(makeWatch({ until: "merged" }), "checks")).not.toHaveProperty("until");
    expect(withoutChecksAnswer(makeWatch({ checksPending: true }))).not.toHaveProperty(
      "checksPending",
    );
  });

  it("treats merged snapshots and post-start closed snapshots as ending watch", () => {
    const startedAt = "2026-01-02T00:00:00.000Z" as ThreadPullRequestWatch["startedAt"];
    expect(pullRequestSnapshotEndsWatch(null, startedAt)).toBe(false);
    expect(
      pullRequestSnapshotEndsWatch(
        {
          state: "merged",
          title: "PR",
          syncedAt: "2026-01-01T00:00:00.000Z" as ThreadPullRequestWatch["startedAt"],
        } as ThreadPullRequestLink["snapshot"],
        startedAt,
      ),
    ).toBe(true);
    // Closed snapshot from before the watch restarted does not end the new watch
    expect(
      pullRequestSnapshotEndsWatch(
        {
          state: "closed",
          title: "PR",
          syncedAt: "2026-01-01T23:59:59.000Z" as ThreadPullRequestWatch["startedAt"],
        } as ThreadPullRequestLink["snapshot"],
        startedAt,
      ),
    ).toBe(false);
    expect(
      pullRequestSnapshotEndsWatch(
        {
          state: "closed",
          title: "PR",
          syncedAt: "2026-01-02T00:00:00.000Z" as ThreadPullRequestWatch["startedAt"],
        } as ThreadPullRequestLink["snapshot"],
        startedAt,
      ),
    ).toBe(true);
  });

  it("detects stale stamps across missing links, headSha changes, and final notices", () => {
    const watch = makeWatch();
    const link = makeLink({ watch });
    const thread = makeAppThread({ pullRequests: [link] });

    expect(isStalePullRequestWatchStamp({ thread, messages: [] }, makeStamp())).toBe(false);
    expect(
      isStalePullRequestWatchStamp({ thread, messages: [] }, makeStamp({ headSha: "sha-other" })),
    ).toBe(true);
    expect(isStalePullRequestWatchStamp({ thread, messages: [] }, makeStamp({ number: 99 }))).toBe(
      true,
    );

    // Watch ended with final notice keeps prior queued wakes valid
    const endedThread = makeAppThread({ pullRequests: [makeLink({ endedWatch: watch })] });
    const finalNotification = {
      source: {
        kind: "monitor",
        pullRequest: makeStamp({ watchEnded: true }),
      },
      outcome: "completed",
      summary: "done",
    } satisfies OrchestrationV2Notification;
    const finalNotice = makeMessage({
      id: "msg-final" as MessageId,
      notification: finalNotification,
    });

    expect(isStalePullRequestWatchStamp({ thread: endedThread, messages: [] }, makeStamp())).toBe(
      true,
    );
    expect(
      isStalePullRequestWatchStamp({ thread: endedThread, messages: [finalNotice] }, makeStamp()),
    ).toBe(false);
  });

  it("rebuilds multi-PR queued wake when one PR becomes stale and strips section on single remaining", () => {
    const stamp1 = makeStamp({
      number: 42,
      section: { text: "PR #42 green", outcome: "completed", summary: "PR #42" },
    });
    const stamp2 = makeStamp({
      number: 43,
      headSha: "stale-sha",
      section: { text: "PR #43 old", outcome: "completed", summary: "PR #43" },
    });
    expect(monitorPullRequestStamps(undefined)).toEqual([]);
    expect(withoutSection(stamp1)).not.toHaveProperty("section");

    const thread = makeAppThread({
      pullRequests: [
        makeLink({ number: 42, watch: makeWatch({ headSha: "sha-1" }) }),
        makeLink({ number: 43, watch: makeWatch({ headSha: "sha-new" }) }),
      ],
    });

    const combinedNotification = {
      source: {
        kind: "monitor",
        pullRequest: stamp1,
        otherPullRequests: [stamp2],
      },
      outcome: "updated",
      summary: "combined",
    } satisfies OrchestrationV2Notification;
    const message = makeMessage({
      id: "msg-1" as MessageId,
      text: "combined",
      notification: combinedNotification,
    });
    const run = { userMessageId: "msg-1" as MessageId } as unknown as OrchestrationV2Run;

    expect(isStalePullRequestWatchWake({ thread, messages: [message] }, run)).toBe(false);
    const rebuilt = currentPullRequestWatchWake({ thread, messages: [message] }, run);
    expect(rebuilt).toBeDefined();
    expect(rebuilt?.text).toContain("PR #42 green");
    expect(rebuilt?.text).not.toContain("PR #43 old");
    const rebuiltSource = rebuilt?.notification?.source;
    expect(rebuiltSource?.kind).toBe("monitor");
    if (rebuiltSource?.kind === "monitor") {
      expect(rebuiltSource.otherPullRequests).toBeUndefined();
      expect(rebuiltSource.pullRequest?.number).toBe(42);
      expect(rebuiltSource.pullRequest?.section).toBeUndefined();
    }
  });

  it.effect(
    "short-circuits duplicate or mismatched thread watch wakes without writing events or effects",
    () =>
      Effect.gen(function* () {
        const watchCreatedAt = "2026-01-01T00:00:00.000Z" as ThreadPullRequestWatch["startedAt"];
        const watchedThread = makeAppThread({
          threadWatches: [
            {
              targetThreadId: "target-1" as ThreadId,
              mode: "continuous",
              createdAt: watchCreatedAt,
              lastNotifiedRunId: "run-already" as RunId,
              lastNotifiedRequestId: "req-already" as RuntimeRequestId,
            },
          ],
        });

        let dispatchedMessages = 0;
        const handlers = createPullRequestWatchHandlers({
          projectionStore: {
            getThread: () => Effect.succeed(watchedThread),
          } as unknown as typeof ProjectionStoreV2.Service,
          emit: (events) => testEmit(events),
          dispatchThreadMutation: () => Effect.void,
          dispatchMessage: () =>
            Effect.sync(() => {
              dispatchedMessages += 1;
            }),
        });

        const wakeNotification = {
          source: { kind: "monitor" },
          outcome: "completed",
          summary: "Watched thread finished",
        } satisfies OrchestrationV2Notification;

        const baseCommand = {
          type: "thread.watch.wake" as const,
          commandId: "cmd-wake-1" as CommandId,
          threadId: "thread-1" as ThreadId,
          targetThreadId: "target-1" as ThreadId,
          messageId: "msg-wake-1" as MessageId,
          text: "Wake up",
          notification: wakeNotification,
        };

        for (const command of [
          { ...baseCommand, terminalRunId: "run-already" as RunId },
          { ...baseCommand, requestId: "req-already" as RuntimeRequestId },
          {
            ...baseCommand,
            expectedWatchCreatedAt:
              "2026-01-02T00:00:00.000Z" as ThreadPullRequestWatch["startedAt"],
          },
        ]) {
          const events = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
          const effects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
          yield* handlers.dispatchThreadWatchWake(command, events, effects);
          expect(yield* Ref.get(events)).toEqual([]);
          expect(yield* Ref.get(effects)).toEqual([]);
        }
        expect(dispatchedMessages).toBe(0);
      }),
  );

  it.effect("rejects stale PR watch sync stamps without mutating thread or queuing wake", () =>
    Effect.gen(function* () {
      const activeWatch = makeWatch({
        startedAt: "2026-01-02T00:00:00.000Z" as ThreadPullRequestWatch["startedAt"],
      });
      const thread = makeAppThread({ pullRequests: [makeLink({ watch: activeWatch })] });

      let mutationCalls = 0;
      let messageCalls = 0;
      const handlers = createPullRequestWatchHandlers({
        projectionStore: {
          getThread: () => Effect.succeed(thread),
        } as unknown as typeof ProjectionStoreV2.Service,
        emit: () => () => Effect.die("emit must not run on stale sync"),
        dispatchThreadMutation: () =>
          Effect.sync(() => {
            mutationCalls += 1;
          }),
        dispatchMessage: () =>
          Effect.sync(() => {
            messageCalls += 1;
          }),
      });

      const events = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
      const effects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
      const wakeNotification = {
        source: { kind: "monitor" },
        outcome: "updated",
        summary: "PR checks updated",
      } satisfies OrchestrationV2Notification;

      const result = yield* Effect.result(
        handlers.dispatchPullRequestWatchSync(
          {
            type: "thread.pull-request-watch.sync",
            commandId: "cmd-sync-stale" as CommandId,
            threadId: "thread-1" as ThreadId,
            host: "github.com",
            repository: "owner/repo",
            number: 42,
            startedAt: "2026-01-01T00:00:00.000Z" as ThreadPullRequestWatch["startedAt"],
            watch: makeWatch(),
            wake: {
              messageId: "msg-stale-wake" as MessageId,
              text: "stale wake",
              notification: wakeNotification,
            },
          },
          events,
          effects,
        ),
      );

      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure).toBeInstanceOf(OrchestratorDispatchError);
      }
      expect(mutationCalls).toBe(0);
      expect(messageCalls).toBe(0);
      expect(yield* Ref.get(events)).toEqual([]);
      expect(yield* Ref.get(effects)).toEqual([]);
    }),
  );
});
