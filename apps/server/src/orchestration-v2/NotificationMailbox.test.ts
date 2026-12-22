import { assert, describe, it } from "@effect/vitest";
import {
  ComposerContextId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import type { ProviderAdapterV2SessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { delegatedCompletionText, withMessageReferences } from "./NotificationMailbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { restartSteerPrompt } from "./restartSteerPrompt.ts";

const now = DateTime.makeUnsafe(1_700_000_000_000);

function makeUserMessage(
  overrides: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage {
  return {
    id: MessageId.make("msg-1"),
    threadId: ThreadId.make("thread-receiver"),
    runId: RunId.make("run-2"),
    nodeId: null,
    role: "user",
    text: `LONG_BODY ${"detailed status report ".repeat(40)}`,
    attachments: [],
    streaming: false,
    createdBy: "agent",
    creationSource: "mcp",
    senderThreadId: ThreadId.make("thread-sender"),
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("NotificationMailbox message references", () => {
  const codex = { driver: ProviderDriverKind.make("codex") };
  const claude = { driver: ProviderDriverKind.make("claudeAgent") };

  it("formats delegated task completion references for single and multiple tasks", () => {
    assert.equal(
      delegatedCompletionText(["node:delegated-task:1"]),
      'Delegated task finished. Read the result with task_status {"taskId":"node:delegated-task:1"}',
    );
    assert.equal(
      delegatedCompletionText(["node:delegated-task:1", "node:delegated-task:2"]),
      'Delegated tasks finished. Call task_status once per taskId in ["node:delegated-task:1","node:delegated-task:2"]',
    );
  });

  it("replaces delegated completion bodies with task_status references for Codex only", () => {
    const message = makeUserMessage({
      text: "Delegated task finished:\nFOUND_BUG_42",
      delegatedCompletion: {
        parentRunId: RunId.make("run-1"),
        generation: 1,
        taskIds: [NodeId.make("node:delegated-task:42")],
      },
    });
    const forCodex = withMessageReferences(message, codex, false);
    assert.notInclude(forCodex.text, "FOUND_BUG_42");
    assert.include(forCodex.text, 'task_status {"taskId":"node:delegated-task:42"}');
    assert.strictEqual(withMessageReferences(message, claude, false), message);
  });

  it("replaces long inter-thread messages with thread_read references for Codex, respecting exemptions", () => {
    const message = makeUserMessage();
    const forCodex = withMessageReferences(message, codex, false);
    assert.notInclude(forCodex.text, "LONG_BODY");
    assert.include(forCodex.text, "thread_read ");
    assert.include(forCodex.text, '"itemId":"turn-item:message:msg-1"');

    // Non-Codex keeps inline text.
    assert.strictEqual(withMessageReferences(message, claude, false), message);
    // Thread-opening task keeps inline text.
    assert.strictEqual(withMessageReferences(message, codex, true), message);
    // Short messages keep inline text.
    const shortMessage = makeUserMessage({ text: "Short ping" });
    assert.strictEqual(withMessageReferences(shortMessage, codex, false), shortMessage);
    // Composer context records keep inline text because thread_read omits records.
    const withContext = makeUserMessage({
      context: {
        version: 1,
        records: [
          {
            version: 1,
            contextId: ComposerContextId.make("ctx-1"),
            label: "README.md",
            kind: "unknown_test_kind",
            payload: {},
          },
        ],
      },
    });
    assert.strictEqual(withMessageReferences(withContext, codex, false), withContext);
  });

  it.effect("preserves Codex message references for carried steers across steering restarts", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-receiver");
      const runId = RunId.make("run-1");
      const providerThreadId = ProviderThreadId.make("provider-thread-1");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const previousAttempt: OrchestrationV2RunAttempt = {
        id: RunAttemptId.make("attempt-1"),
        runId,
        attemptOrdinal: 1,
        rootNodeId: NodeId.make("node-root-1"),
        providerInstanceId,
        providerThreadId,
        providerTurnId: null,
        reason: "initial",
        status: "interrupted",
        startedAt: now,
        completedAt: now,
      };
      const restartAttempt: OrchestrationV2RunAttempt = {
        ...previousAttempt,
        id: RunAttemptId.make("attempt-2"),
        attemptOrdinal: 2,
        reason: "steering_restart",
        status: "running",
        completedAt: null,
      };
      const shortSteer: Extract<OrchestrationV2TurnItem, { type: "user_message" }> = {
        id: TurnItemId.make("turn-item:message:steer-1"),
        threadId,
        runId,
        nodeId: null,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "pending",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "user_message",
        messageId: MessageId.make("steer-1"),
        text: "update one",
        attachments: [],
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: ThreadId.make("thread-worker"),
        inputIntent: "steer",
      };
      const longSteer: Extract<OrchestrationV2TurnItem, { type: "user_message" }> = {
        ...shortSteer,
        id: TurnItemId.make("turn-item:message:steer-2"),
        ordinal: 2,
        messageId: MessageId.make("steer-2"),
        text: "long update ".repeat(200),
      };
      const replacement = makeUserMessage({
        id: MessageId.make("msg-replacement"),
        runId,
        text: "replacement",
        createdBy: "user",
        creationSource: "web",
        senderThreadId: undefined,
      });
      const fakeSession = {
        driver: ProviderDriverKind.make("codex"),
        instanceId: providerInstanceId,
        providerSessionId: ProviderSessionId.make("session-1"),
        supportsRestartSteerReceipts: () => true,
      } as unknown as ProviderAdapterV2SessionRuntime;
      const fakeStore = {
        getThreadRecords: () => Effect.succeed({ turnItems: [shortSteer, longSteer] }),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"];

      const result = yield* restartSteerPrompt({
        attempt: restartAttempt,
        attempts: [previousAttempt, restartAttempt],
        providerMessage: replacement,
        manualResume: false,
        session: fakeSession,
      }).pipe(Effect.provideService(ProjectionStore.ProjectionStoreV2, fakeStore));

      assert.include(result.promptText, "update one");
      assert.notInclude(result.promptText, "long update long update");
      assert.include(
        result.promptText,
        'thread_read {"threadId":"thread-receiver","itemId":"turn-item:message:steer-2","maxCharsPerItem":20000}',
      );
      assert.include(result.promptText, "User message:\nreplacement");
    }),
  );
});
