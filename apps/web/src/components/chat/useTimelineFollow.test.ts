import { describe, expect, it } from "vite-plus/test";

import {
  isLongWorkGroup,
  LONG_WORK_GROUP_COLLAPSE_ENTRY_COUNT,
  LONG_WORK_GROUP_COLLAPSE_OUTPUT_CHARS,
  resolveTimelineIsAtEnd,
  resolveWorkGroupExpanded,
  shouldScrollForComposerInsetGrowth,
} from "./MessagesTimeline.logic";
import type { WorkLogEntry } from "../../session-logic";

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
        defaultExpandLongGroups: true,
      }),
    ).toBe(false);
    expect(
      resolveWorkGroupExpanded({
        groupId: "group-short",
        entries: shortEntries,
        defaultExpandLongGroups: true,
      }),
    ).toBe(true);
    expect(
      resolveWorkGroupExpanded({
        groupId: "group-long",
        entries: manyEntries,
        expandedWorkGroupIds: new Set(["group-long"]),
        defaultExpandLongGroups: true,
      }),
    ).toBe(true);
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
