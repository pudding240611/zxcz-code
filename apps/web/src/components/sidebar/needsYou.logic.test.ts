import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, NodeId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import * as DateTime from "effect/DateTime";

import { buildNeedsYouQueue, type NeedsYouThreadInput } from "./needsYou.logic";

const ENV_ID = EnvironmentId.make("env-local");
const NOW_MS = Date.parse("2026-10-05T12:00:00.000Z");

function makeThread(
  overrides: Partial<NeedsYouThreadInput> & { id: ThreadId },
): NeedsYouThreadInput {
  return {
    environmentId: ENV_ID,
    title: "Thread",
    updatedAt: "2026-10-05T11:55:00.000Z",
    pendingRuntimeRequest: null,
    lastErrorCode: null,
    remoteStopStatus: null,
    snoozedUntil: null,
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

describe("needsYou.logic", () => {
  it("partitions active and snoozed needs_you items across approvals, stalls, and human blocks", () => {
    const approvalThread = makeThread({
      id: ThreadId.make("t-approval"),
      title: "Needs approval",
      updatedAt: "2026-10-05T11:59:00.000Z",
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-1"),
        kind: "command",
        blocking: true,
        createdAt: "2026-10-05T11:59:00.000Z" as never,
      },
    });
    const stalledThread = makeThread({
      id: ThreadId.make("t-stalled"),
      title: "Stalled escalation",
      updatedAt: "2026-10-05T11:58:00.000Z",
      lastErrorCode: "stalled_terminal",
    });
    const snoozedBlockedThread = makeThread({
      id: ThreadId.make("t-snoozed"),
      title: "Snoozed human block",
      updatedAt: "2026-10-05T11:57:00.000Z",
      snoozedUntil: "2026-10-05T13:00:00.000Z",
      remoteStopStatus: {
        state: "remote_state_unknown",
        detail: "Remote runner did not confirm stop.",
        needsAttention: true,
        updatedAt: "2026-10-05T11:57:00.000Z" as never,
      },
    });
    const expiredSnoozeThread = makeThread({
      id: ThreadId.make("t-woke"),
      title: "Woke from snooze",
      updatedAt: "2026-10-05T11:56:00.000Z",
      snoozedUntil: "2026-10-05T11:59:00.000Z",
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-2"),
        kind: "user_input",
        blocking: true,
        createdAt: "2026-10-05T11:56:00.000Z" as never,
      },
    });
    const healthyThread = makeThread({
      id: ThreadId.make("t-healthy"),
      title: "Healthy",
    });

    const queue = buildNeedsYouQueue(
      [approvalThread, stalledThread, snoozedBlockedThread, expiredSnoozeThread, healthyThread],
      NOW_MS,
    );

    expect(queue.active.map((item) => item.threadId)).toEqual([
      "t-approval",
      "t-stalled",
      "t-woke",
    ]);
    expect(queue.active[0]?.reasons).toEqual(["pending_approval"]);
    expect(queue.active[1]?.reasons).toEqual(["stalled_escalation"]);
    expect(queue.active[2]?.reasons).toEqual(["pending_user_input"]);

    expect(queue.snoozed.map((item) => item.threadId)).toEqual(["t-snoozed"]);
    expect(queue.snoozed[0]?.reasons).toEqual(["human_blocked"]);
    expect(queue.snoozed[0]?.snoozed).toBe(true);
  });

  it("reads pendingRuntimeRequest, lastErrorCode, and remoteStopStatus from EnvironmentThreadShell.source and removes resolved/archived items", () => {
    const shellApproval = {
      id: ThreadId.make("t-shell-approval"),
      environmentId: ENV_ID,
      title: "Shell approval",
      updatedAt: "2026-10-05T11:59:00.000Z",
      snoozedUntil: null,
      archivedAt: null,
      deletedAt: null,
      source: {
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("req-shell-1"),
          kind: "command" as const,
          blocking: true,
          createdAt: "2026-10-05T11:59:00.000Z" as never,
        },
        lastErrorCode: null,
        remoteStopStatus: null,
      },
    };
    const shellStalled = {
      id: ThreadId.make("t-shell-stalled"),
      environmentId: ENV_ID,
      title: "Shell stalled",
      updatedAt: "2026-10-05T11:58:00.000Z",
      snoozedUntil: null,
      archivedAt: null,
      deletedAt: null,
      source: {
        pendingRuntimeRequest: null,
        lastErrorCode: "stalled_terminal",
        remoteStopStatus: null,
      },
    };
    const archivedShell = {
      ...shellApproval,
      id: ThreadId.make("t-shell-archived"),
      archivedAt: "2026-10-05T11:59:30.000Z",
    };

    const queue = buildNeedsYouQueue([shellApproval, shellStalled, archivedShell], NOW_MS);
    expect(queue.active.map((item) => item.threadId)).toEqual([
      "t-shell-approval",
      "t-shell-stalled",
    ]);
    expect(queue.active[0]?.reasons).toEqual(["pending_approval"]);
    expect(queue.active[1]?.reasons).toEqual(["stalled_escalation"]);

    const afterResolve = buildNeedsYouQueue(
      [{ ...shellApproval, source: { ...shellApproval.source, pendingRuntimeRequest: null } }],
      NOW_MS,
    );
    expect(afterResolve.active).toEqual([]);
  });

  it("projects restart-preserved message-capability approvals as actionable", () => {
    const reqId = RuntimeRequestId.make("req-durable-msg");
    const projected = derivePendingThreadRequests({
      runtimeRequests: [
        {
          id: reqId,
          nodeId: NodeId.make("node-1"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: DateTime.makeUnsafe(NOW_MS),
          resolvedAt: null,
        },
      ],
      turnItems: [],
    });
    expect(projected.approvals).toHaveLength(1);
    expect(projected.approvals[0]?.requestId).toBe(reqId);
    expect(projected.approvals[0]?.responseCapability).toBe("live");
    expect(projected.approvals[0]?.supportsFeedback).toBe(true);
  });
});
