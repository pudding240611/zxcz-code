import { RunId, RuntimeRequestId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  dedupeSupersededApprovalEntries,
  isLongWorkGroup,
  LONG_WORK_GROUP_COLLAPSE_ENTRY_COUNT,
  LONG_WORK_GROUP_COLLAPSE_OUTPUT_CHARS,
  resolveTimelineIsAtEnd,
  resolveWorkGroupExpanded,
  shouldScrollForComposerInsetGrowth,
} from "./MessagesTimeline.logic";
import type { TimelineEntry, WorkLogEntry } from "../../session-logic";

function makeWorkEntry(index: number, overrides: Partial<WorkLogEntry> = {}): WorkLogEntry {
  return {
    id: `work-${index}`,
    createdAt: "2026-01-01T00:00:00.000Z",
    label: `Tool ${index}`,
    tone: "tool",
    ...overrides,
  };
}

describe("MessagesTimeline scroll stability & long group collapse", () => {
  it("collapses long output groups by default while honoring explicit user expansion", () => {
    const shortEntries = [makeWorkEntry(1, { detail: "ok" })];
    const manyEntries = Array.from({ length: LONG_WORK_GROUP_COLLAPSE_ENTRY_COUNT }, (_, index) =>
      makeWorkEntry(index),
    );
    const largeOutputEntries = [
      makeWorkEntry(1, { detail: "x".repeat(LONG_WORK_GROUP_COLLAPSE_OUTPUT_CHARS) }),
    ];

    expect(isLongWorkGroup(shortEntries)).toBe(false);
    expect(isLongWorkGroup(manyEntries)).toBe(true);
    expect(isLongWorkGroup(largeOutputEntries)).toBe(true);

    expect(
      resolveWorkGroupExpanded({
        groupId: "group-long",
        entries: manyEntries,
      }),
    ).toBe(false);
    expect(
      resolveWorkGroupExpanded({
        groupId: "group-long",
        entries: manyEntries,
        expandedWorkGroupIds: new Set(["group-long"]),
      }),
    ).toBe(true);
  });

  it("drops superseded stale approval entries when the same requestId is re-emitted in a turn", () => {
    const runId = RunId.make("run-approval-1");
    const requestId = RuntimeRequestId.make("req-approval-1");
    const threadId = ThreadId.make("thread-approval-1");
    const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    const makeApprovalEntry = (id: string, status: "completed" | "running"): TimelineEntry => ({
      id,
      kind: "work",
      createdAt: "2026-01-01T00:00:00.000Z",
      entry: makeWorkEntry(1, {
        id,
        runId,
        projectedItem: {
          position: 0,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make(id),
          item: {
            id: TurnItemId.make(id),
            type: "approval_request",
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status,
            requestId,
            requestKind: "command",
            title: "Run command",
            startedAt: now,
            completedAt: status === "completed" ? now : null,
            updatedAt: now,
          },
        },
      }),
    });

    const stale = makeApprovalEntry("approval-stale", "completed");
    const active = makeApprovalEntry("approval-active", "running");
    const result = dedupeSupersededApprovalEntries([stale, active]);
    expect(result.map((entry) => entry.id)).toEqual(["approval-active"]);
  });

  it("ignores sub-pixel composer inset jitter and never scrolls when follow is disengaged", () => {
    expect(
      shouldScrollForComposerInsetGrowth({
        previousInset: 120,
        nextInset: 121,
        isFollowing: true,
      }),
    ).toBe(false);
    expect(
      shouldScrollForComposerInsetGrowth({
        previousInset: 120,
        nextInset: 152,
        isFollowing: false,
      }),
    ).toBe(false);
    expect(
      shouldScrollForComposerInsetGrowth({
        previousInset: 120,
        nextInset: 152,
        isFollowing: true,
      }),
    ).toBe(true);
  });

  it("computes logical bottom without double-subtracting composer inset", () => {
    expect(
      resolveTimelineIsAtEnd({
        isAtEnd: false,
        contentLength: 1_200,
        scroll: 580,
        scrollLength: 600,
      }),
    ).toBe(true);
    expect(
      resolveTimelineIsAtEnd({
        isAtEnd: true,
        contentLength: 1_200,
        scroll: 400,
        scrollLength: 600,
      }),
    ).toBe(false);
  });
});
