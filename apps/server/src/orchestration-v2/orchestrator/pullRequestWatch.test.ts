import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import type {
  MessageId,
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  ThreadPullRequestLink,
  ThreadPullRequestWatch,
} from "@t3tools/contracts";

import {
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
    const thread = { pullRequests: [link] } as unknown as OrchestrationV2AppThread;

    expect(isStalePullRequestWatchStamp({ thread, messages: [] }, makeStamp())).toBe(false);
    expect(
      isStalePullRequestWatchStamp({ thread, messages: [] }, makeStamp({ headSha: "sha-other" })),
    ).toBe(true);
    expect(isStalePullRequestWatchStamp({ thread, messages: [] }, makeStamp({ number: 99 }))).toBe(
      true,
    );

    // Watch ended with final notice keeps prior queued wakes valid
    const endedThread = {
      pullRequests: [makeLink({ endedWatch: watch })],
    } as unknown as OrchestrationV2AppThread;
    const finalNotice = {
      id: "msg-final" as MessageId,
      notification: {
        source: {
          kind: "monitor" as const,
          pullRequest: makeStamp({ watchEnded: true }),
        },
        outcome: "info" as const,
        summary: "done",
      },
    } as unknown as OrchestrationV2ConversationMessage;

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

    const thread = {
      pullRequests: [
        makeLink({ number: 42, watch: makeWatch({ headSha: "sha-1" }) }),
        makeLink({ number: 43, watch: makeWatch({ headSha: "sha-new" }) }),
      ],
    } as unknown as OrchestrationV2AppThread;

    const message = {
      id: "msg-1" as MessageId,
      text: "combined",
      createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      notification: {
        source: {
          kind: "monitor" as const,
          pullRequest: stamp1,
          otherPullRequests: [stamp2],
        },
        outcome: "info" as const,
        summary: "combined",
      },
    } as unknown as OrchestrationV2ConversationMessage;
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
});
