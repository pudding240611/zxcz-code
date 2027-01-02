import { assert, it } from "@effect/vitest";
import {
  ContextTransferId,
  MessageId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffBudget,
  handoffByteCap,
} from "@t3tools/provider-core/server/handoffBudget";
import { deliverContextHandoffs } from "./ContextHandoffDelivery.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { ProjectionStoreThreadNotFoundError } from "./ProjectionStore.ts";

const layerTest = ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer));

function importedItem(
  input:
    | {
        readonly role: "user";
        readonly id: string;
        readonly text: string;
        readonly ordinal: number;
      }
    | {
        readonly role: "assistant";
        readonly id: string;
        readonly text: string;
        readonly ordinal: number;
      },
): OrchestrationV2TurnItem {
  const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  const base = {
    id: TurnItemId.make(`turn-item:${input.id}`),
    threadId: ThreadId.make("thread:legacy-context"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed" as const,
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    messageId: MessageId.make(`message:${input.id}`),
    text: input.text,
  };
  return input.role === "user"
    ? {
        ...base,
        createdBy: "user",
        creationSource: "server",
        type: "user_message",
        inputIntent: "turn_start",
        attachments: [],
      }
    : {
        ...base,
        type: "assistant_message",
        streaming: false,
      };
}

it.layer(layerTest)("ContextHandoffService legacy import", (it) => {
  it.effect("prepares imported history for the first native v2 turn", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:first-v2"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [
          importedItem({ role: "user", id: "one", text: "What did we decide?", ordinal: 1 }),
          importedItem({
            role: "assistant",
            id: "two",
            text: "We decided to keep the migration lightweight.",
            ordinal: 2,
          }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      assert.equal(handoff.strategy, "manual_context");
      assert.deepStrictEqual(handoff.fromProviderThreadIds, []);
      assert.include(handoff.summaryText, "What did we decide?");
      assert.include(handoff.summaryText, "keep the migration lightweight");
    }),
  );

  it.effect("preserves role attribution when truncating imported history", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:first-v2"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [
          importedItem({
            role: "user",
            id: "long",
            text: `${"x".repeat(35_000)} retained final words`,
            ordinal: 1,
          }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      assert.isAtMost(handoff.summaryText.length, 32_000);
      assert.include(handoff.summaryText, "User:\n... retained final words");
      assert.notMatch(handoff.summaryText, /\n+x+ retained final words/);
    }),
  );

  it.effect("retains the newest oversized import even when it has no whitespace", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:first-v2"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [
          importedItem({
            role: "assistant",
            id: "older",
            text: "older message",
            ordinal: 1,
          }),
          importedItem({
            role: "user",
            id: "long-single-token",
            text: `${"🧪".repeat(20_000)}LATEST_SINGLE_TOKEN`,
            ordinal: 2,
          }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      assert.include(
        handoff.history?.omittedItemIds ?? [],
        TurnItemId.make("turn-item:long-single-token"),
      );
      assert.isAtMost(handoff.summaryText.length, 32_000);
      assert.include(handoff.summaryText, "User:\n... ");
      assert.include(handoff.summaryText, "LATEST_SINGLE_TOKEN");
      assert.notInclude(handoff.summaryText, "\ufffd");
    }),
  );
});

it.layer(layerTest)("ContextHandoffService token cap", (it) => {
  it.effect("retains a long reply within the configured token cap", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const replyText = "Detailed plan.\n".repeat(1_400);
      const handoff = yield* service.prepareProviderHandoff({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:handoff"),
        transferId: null,
        fromProviderThreadIds: [ProviderThreadId.make("provider-thread:source")],
        toProviderThreadId: ProviderThreadId.make("provider-thread:target"),
        fromProviderInstanceId: ProviderInstanceId.make("codex"),
        toProviderInstanceId: ProviderInstanceId.make("claude"),
        coveredRunOrdinals: { from: 1, to: 1 },
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
        strategy: "full_thread_summary",
        items: [
          importedItem({ role: "user", id: "request", text: "Write a plan", ordinal: 1 }),
          importedItem({ role: "assistant", id: "long-reply", text: replyText, ordinal: 2 }),
        ],
      });
      assert.deepEqual(
        handoff.history?.messages.map((message) => message.text),
        ["Write a plan", replyText],
      );
      assert.equal(handoff.history?.omittedItems, 0);
    }),
  );
});

it.effect("caps the side chat context block without summarizing discarded parent history", () =>
  Effect.gen(function* () {
    const parentThreadId = ThreadId.make("thread:side-chat-parent");
    let summarizedItems = 0;
    const parentItems = Array.from({ length: 60 }, (_, index) => ({
      ...importedItem({
        role: index % 2 === 0 ? "user" : "assistant",
        id: `parent-${index}`,
        text: `item-${index} ${"x".repeat(228)}😀${"x".repeat(70)}`,
        ordinal: index,
      }),
      get text() {
        summarizedItems++;
        return `item-${index} ${"x".repeat(228)}😀${"x".repeat(70)}`;
      },
    }));
    const service = yield* ContextHandoffService.ContextHandoffServiceV2;
    const handoff = yield* service.prepareSideChatContext({
      parentThreadId,
      threadId: ThreadId.make("thread:side-chat"),
      targetRunId: RunId.make("run:side-chat"),
      transferId: ContextTransferId.make("transfer:side-chat"),
      toProviderThreadId: ProviderThreadId.make("provider-thread:side-chat"),
      fromProviderInstanceId: ProviderInstanceId.make("codex"),
      toProviderInstanceId: ProviderInstanceId.make("codex"),
      coveredRunOrdinals: { from: 1, to: 1 },
      parentItems,
      createdAt: DateTime.makeUnsafe(0),
    });
    const context = handoff.summaryText;
    assert.isBelow(summarizedItems, parentItems.length);

    assert.include(context, "- Earlier items truncated.");
    assert.notInclude(context, "item-0 ");
    assert.include(context, "- Assistant: item-59 ");
    assert.isAtMost(context.length, 8_000);
    assert.isTrue(context.isWellFormed());
    assert.isTrue(
      context.endsWith(
        `Use thread_read on thread ${parentThreadId} to see the main thread's live state.`,
      ),
    );

    const framingOnly = ContextHandoffService.makeSideChatContext({
      parentThreadId,
      digest: [],
    });
    assert.isTrue(framingOnly.startsWith("You are in a side chat beside the main thread."));
    assert.notInclude(framingOnly, "Main thread activity");

    const multiFilePatch = ContextHandoffService.makeSideChatContext({
      parentThreadId,
      digest: [
        {
          id: TurnItemId.make("turn-item:patch"),
          threadId: parentThreadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 60,
          status: "completed",
          title: null,
          startedAt: null,
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(0),
          type: "file_change",
          fileName: "src/a.ts",
          changes: [
            { operation: "update", path: "src/a.ts" },
            { operation: "add", path: "src/b.ts" },
            { operation: "update", path: "src/new.ts", oldPath: "src/old.ts" },
          ],
        },
      ],
    });
    assert.include(multiFilePatch, "- File change: src/a.ts, src/b.ts, src/new.ts");
  }).pipe(Effect.provide(layerTest)),
);

it("covers the run range of a very long delta", () => {
  const runs = [
    { id: RunId.make("run:long-delta-early"), ordinal: 2 },
    { id: RunId.make("run:long-delta-late"), ordinal: 5 },
  ];
  const items = Array.from({ length: 150_000 }, (_, index) => ({
    runId: runs[index % 2]!.id,
  }));

  assert.deepEqual(
    ContextHandoffService.visibleDeltaRunOrdinals({ runs }, [...items, { runId: null }]),
    { from: 2, to: 5 },
  );
});

it.effect("inherited history stops at a missing fork ancestor", () =>
  Effect.gen(function* () {
    const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    const threadId = ThreadId.make("thread:fork-of-missing");
    const thread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:fork-of-missing"),
      title: "Fork of a missing thread",
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: {
        type: "run",
        threadId: ThreadId.make("thread:missing-ancestor"),
        runId: RunId.make("run:missing-ancestor"),
      },
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      deletedAt: null,
    };
    const items = yield* ContextHandoffService.readInheritedHandoffItems(
      {
        getHandoffItems: () => Effect.succeed([]),
        getForkSourceRunIds: () => Effect.succeed([]),
        getThreadRecords: (missing) =>
          Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId: missing })),
      },
      thread,
    );
    assert.deepEqual(items, []);
  }),
);

const clearNow = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const clearAncestorId = ThreadId.make("thread:ancestor-before-clear");
const clearSourceId = ThreadId.make("thread:source-with-clear");
const clearAncestorRunId = RunId.make("run:ancestor-1");

function clearRun(id: RunId, threadId: ThreadId, ordinal: number, freshContext?: boolean) {
  return {
    id,
    threadId,
    ordinal,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    providerThreadId: ProviderThreadId.make(`pt:${id}`),
    userMessageId: MessageId.make(`msg:${id}`),
    rootNodeId: null as never,
    activeAttemptId: null,
    status: "completed" as const,
    queuePosition: null,
    requestedAt: clearNow,
    startedAt: clearNow,
    completedAt: clearNow,
    checkpointId: null,
    contextHandoffId: null,
    ...(freshContext ? { freshContext: true } : {}),
  };
}

function clearUserItem(
  id: string,
  threadId: ThreadId,
  runId: RunId,
  text: string,
  ordinal: number,
  scheduledTaskId?: string,
) {
  return {
    ...importedItem({ role: "user", id, text, ordinal }),
    threadId,
    runId,
    ...(scheduledTaskId === undefined ? {} : { scheduledTaskId }),
  } as OrchestrationV2TurnItem;
}

function clearThread(
  id: ThreadId,
  forkedFrom: OrchestrationV2AppThread["forkedFrom"],
): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId: ProjectId.make("project:clear-fork"),
    title: id,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: clearAncestorId },
    forkedFrom,
    createdAt: clearNow,
    updatedAt: clearNow,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    deletedAt: null,
  };
}

/** Portable fork history of a source forked from an ancestor, through its last run. */
const readClearFork = Effect.fn(function* (
  sourceRuns: ReadonlyArray<ReturnType<typeof clearRun>>,
  sourceItems: ReadonlyArray<OrchestrationV2TurnItem>,
) {
  const sourceThread = clearThread(clearSourceId, {
    type: "run",
    threadId: clearAncestorId,
    runId: clearAncestorRunId,
  });
  const fork = clearThread(ThreadId.make("thread:clear-fork"), {
    type: "run",
    threadId: clearSourceId,
    runId: sourceRuns.at(-1)!.id,
  });
  const store = {
    getForkSourceRunIds: (threadId: ThreadId) =>
      Effect.succeed(
        threadId === clearSourceId ? [clearAncestorRunId] : sourceRuns.map((run) => run.id),
      ),
    getHandoffItems: (threadId: ThreadId) =>
      Effect.succeed(
        threadId === clearAncestorId
          ? [clearUserItem("anc", clearAncestorId, clearAncestorRunId, "ancestor history", 1)]
          : sourceItems,
      ),
    getThreadRecords: (threadId: ThreadId) =>
      Effect.succeed(
        (threadId === clearAncestorId
          ? {
              thread: clearThread(clearAncestorId, null),
              runs: [clearRun(clearAncestorRunId, clearAncestorId, 1)],
              attempts: [],
            }
          : {
              thread: sourceThread,
              runs: sourceRuns,
              attempts: [],
            }) as never,
      ),
  };
  const items = yield* ContextHandoffService.readForkHistoryItems(
    store as never,
    { thread: sourceThread, runs: sourceRuns, attempts: [] } as never,
    sourceRuns.at(-1)!,
    fork,
  );
  return items.map((item) => (item.type === "user_message" ? item.text : ""));
});

it.effect("portable fork history stops at /clear (freshContext) and drops ancestor history", () =>
  Effect.gen(function* () {
    const before = RunId.make("run:source-1");
    const clear = RunId.make("run:source-2-clear");
    const texts = yield* readClearFork(
      [clearRun(before, clearSourceId, 1), clearRun(clear, clearSourceId, 2, true)],
      [
        clearUserItem("old", clearSourceId, before, "before clear", 1),
        clearUserItem("new", clearSourceId, clear, "after clear", 2),
      ],
    );
    assert.deepEqual(texts, ["after clear"]);
  }),
);

it.effect("portable fork history keeps history past a restarted scheduled fresh run", () =>
  Effect.gen(function* () {
    const before = RunId.make("run:source-1");
    const scheduled = RunId.make("run:source-2-scheduled");
    const after = RunId.make("run:source-3");
    // A steering restart points userMessageId at the steer, which carries no scheduledTaskId.
    const scheduledRun = {
      ...clearRun(scheduled, clearSourceId, 2, true),
      userMessageId: MessageId.make("message:steer"),
    };
    const texts = yield* readClearFork(
      [clearRun(before, clearSourceId, 1), scheduledRun, clearRun(after, clearSourceId, 3)],
      [
        clearUserItem("old", clearSourceId, before, "before schedule", 1),
        clearUserItem("sched", clearSourceId, scheduled, "scheduled prompt", 2, "task-1"),
        clearUserItem("steer", clearSourceId, scheduled, "steer", 3),
        clearUserItem("new", clearSourceId, after, "after schedule", 4),
      ],
    );
    assert.deepEqual(texts, [
      "ancestor history",
      "before schedule",
      "scheduled prompt",
      "steer",
      "after schedule",
    ]);
  }),
);

it.layer(layerTest)("ContextHandoffService reference-first handoff", (it) => {
  it.effect(
    "shrinks bulky command/diff/file projections while preserving cross-account sanitization and key refs",
    () =>
      Effect.gen(function* () {
        const service = yield* ContextHandoffService.ContextHandoffServiceV2;
        const now = DateTime.makeUnsafe("2026-12-31T02:00:00.000Z");
        const threadId = ThreadId.make("thread:reference-first");
        const runId = RunId.make("run:quota-switch-source");
        const makeBase = (
          id: string,
          ordinal: number,
          status: OrchestrationV2TurnItem["status"] = "completed",
        ) => ({
          id: TurnItemId.make(`turn-item:${id}`),
          threadId,
          runId,
          nodeId: null,
          providerThreadId: ProviderThreadId.make("provider-thread:source-acct"),
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal,
          status,
          title: null,
          startedAt: now,
          completedAt: status === "completed" ? now : null,
          updatedAt: now,
        });

        const verbosePassLog = Array.from(
          { length: 220 },
          (_, i) => `[test ${i}] PASS packages/provider-core/src/server/handoffBudget.ts check ok`,
        ).join("\n");
        const verboseFailLog = [
          ...Array.from({ length: 180 }, (_, i) => `[build ${i}] compiling module chunk_${i}.ts`),
          "On branch feat/prompt-cache-and-handoff-efficiency at commit e3dd7fc176 (PR #523)",
          "Using remote https://bot:supersecret@git.example.com/org/repo.git with api_key=ghp_1234567890abcdefghij123456",
          "<thinking>SECRET_LOG_THINKING_DO_NOT_LEAK</thinking>",
          "ERROR in apps/server/src/orchestration-v2/ContextHandoffService.ts:565:12",
          "TS2322: Type 'string' is not assignable to type 'number'",
        ].join("\n");
        const largeDiff = [
          "```diff",
          "diff --git a/apps/server/src/orchestration-v2/ContextHandoffService.ts b/apps/server/src/orchestration-v2/ContextHandoffService.ts",
          "--- a/apps/server/src/orchestration-v2/ContextHandoffService.ts",
          "+++ b/apps/server/src/orchestration-v2/ContextHandoffService.ts",
          "@@ -540,12 +540,36 @@",
          ...Array.from({ length: 60 }, (_, i) => `+  const compactedLine${i} = ${i};`),
          ...Array.from({ length: 25 }, (_, i) => `-  const legacyLine${i} = ${i};`),
          "```",
        ].join("\n");
        const repeatedFileBlock = [
          "```ts",
          ...Array.from(
            { length: 25 },
            (_, i) =>
              `export const handoffHelper${i} = "packages/provider-core/src/server/handoffBudget.ts:${i}";`,
          ),
          "```",
        ].join("\n");

        const items: ReadonlyArray<OrchestrationV2TurnItem> = [
          {
            ...makeBase("u1", 1),
            type: "user_message",
            messageId: MessageId.make("msg:rf-u1"),
            text: "Upgrade handoff and fix the typecheck failure. Must never break cross-account sanitization.",
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
            attachments: [],
          },
          {
            ...makeBase("reasoning-secret", 2),
            type: "reasoning",
            text: "SECRET_REASONING_CHAIN_DO_NOT_LEAK",
            streaming: false,
          },
          {
            ...makeBase("f1", 3),
            type: "file_change",
            fileName: "packages/provider-core/src/server/handoffBudget.ts",
            diffStr: largeDiff,
            changes: [
              { path: "packages/provider-core/src/server/handoffBudget.ts", operation: "update" },
            ],
          },
          {
            ...makeBase("c1", 4),
            type: "command_execution",
            input: "vp test run packages/provider-core/src/server/handoffBudget.test.ts",
            exitCode: 0,
            output: verbosePassLog,
          },
          {
            ...makeBase("a1", 5),
            type: "assistant_message",
            messageId: MessageId.make("msg:rf-a1"),
            text: `<thinking>SECRET_INLINE_THOUGHT_DO_NOT_LEAK</thinking>\nWe decided to switch handoff to reference-first compaction.\n${largeDiff}\n${repeatedFileBlock}`,
            streaming: false,
          },
          {
            ...makeBase("c2", 6, "failed"),
            type: "command_execution",
            input: "vp run typecheck",
            exitCode: 1,
            output: verboseFailLog,
          },
          {
            ...makeBase("f2", 7),
            type: "file_change",
            fileName: "packages/provider-core/src/server/handoffBudget.ts",
            changes: [
              { path: "packages/provider-core/src/server/handoffBudget.ts", operation: "update" },
              {
                path: "apps/server/src/orchestration-v2/ContextHandoffService.ts",
                operation: "update",
              },
            ],
          },
          {
            ...makeBase("a2", 8),
            type: "assistant_message",
            messageId: MessageId.make("msg:rf-a2"),
            text: `Updated snippet:\n${repeatedFileBlock}`,
            streaming: false,
          },
          {
            ...makeBase("orphan-cmd", 9, "running"),
            type: "command_execution",
            input:
              "curl -H 'Authorization: Bearer sk-orphan-secret-1234567890abcdef' https://internal.example.com",
            output: "ORPHAN_RUNNING_SECRET_OUTPUT",
          },
          {
            ...makeBase("orphan-tool", 10, "running"),
            type: "dynamic_tool",
            toolName: "edit_file",
            input: { path: "apps/server/src/orchestration-v2/ContextHandoffService.ts" },
          },
          {
            ...makeBase("todo-open", 11),
            type: "todo_list",
            planId: PlanId.make("plan:rf"),
            steps: [
              { id: "step-1", text: "Compact large command logs", status: "completed" },
              { id: "step-2", text: "Fix TS2322 in ContextHandoffService.ts", status: "running" },
            ],
          },
        ];

        const rawPayloadBytes = Buffer.byteLength(
          [verbosePassLog, verboseFailLog, largeDiff, repeatedFileBlock, repeatedFileBlock].join(
            "\n",
          ),
          "utf8",
        );

        const handoff = yield* service.prepareProviderHandoff({
          threadId,
          targetRunId: RunId.make("run:quota-switch-target"),
          transferId: null,
          fromProviderThreadIds: [ProviderThreadId.make("provider-thread:source-acct")],
          toProviderThreadId: ProviderThreadId.make("provider-thread:target-acct"),
          fromProviderInstanceId: ProviderInstanceId.make("claude-a"),
          toProviderInstanceId: ProviderInstanceId.make("claude-b"),
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "full_thread_summary",
          items,
          createdAt: now,
        });

        const handoffBytes = Buffer.byteLength(handoff.summaryText, "utf8");
        assert.isBelow(handoffBytes, rawPayloadBytes * 0.35);
        assert.isAtMost(handoffBytes, handoffByteCap(DEFAULT_HANDOFF_TOKEN_CAP));

        // Cross-account privacy sanitization must hold without degradation (including checkpoint & credentials).
        assert.notInclude(handoff.summaryText, "SECRET_REASONING_CHAIN_DO_NOT_LEAK");
        assert.notInclude(handoff.summaryText, "SECRET_INLINE_THOUGHT_DO_NOT_LEAK");
        assert.notInclude(handoff.summaryText, "SECRET_LOG_THINKING_DO_NOT_LEAK");
        assert.notInclude(handoff.summaryText, "sk-orphan-secret-1234567890abcdef");
        assert.notInclude(handoff.summaryText, "ORPHAN_RUNNING_SECRET_OUTPUT");
        assert.notInclude(handoff.summaryText, "supersecret");
        assert.notInclude(handoff.summaryText, "ghp_1234567890abcdefghij123456");
        assert.isFalse(
          (handoff.history?.messages ?? []).some(
            (msg) =>
              msg.itemId === TurnItemId.make("turn-item:orphan-tool") ||
              msg.itemId === TurnItemId.make("turn-item:orphan-cmd"),
          ),
        );

        // Key file paths, error summary, commit/PR/branch refs (extracted from omitted logs), and unfinished task state must survive.
        assert.include(handoff.summaryText, "Structured Handoff Checkpoint:");
        assert.include(handoff.summaryText, "packages/provider-core/src/server/handoffBudget.ts");
        assert.include(
          handoff.summaryText,
          "apps/server/src/orchestration-v2/ContextHandoffService.ts",
        );
        assert.include(
          handoff.summaryText,
          "TS2322: Type 'string' is not assignable to type 'number'",
        );
        assert.include(handoff.summaryText, "PR #523");
        assert.include(handoff.summaryText, "commit e3dd7fc176");
        assert.include(handoff.summaryText, "feat/prompt-cache-and-handoff-efficiency");
        assert.include(handoff.summaryText, "Fix TS2322 in ContextHandoffService.ts");
        assert.include(
          handoff.summaryText,
          'thread_read(threadId="thread:reference-first", itemId="turn-item:c2", view="activity")',
        );

        // Walk the prepared handoff through real handoffBudget() + deliverContextHandoffs().
        const targetProviderThread: OrchestrationV2ProviderThread = {
          id: ProviderThreadId.make("provider-thread:target-acct"),
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claude-b"),
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        };
        const deliveryBudget = handoffBudget({
          tokenCap: DEFAULT_HANDOFF_TOKEN_CAP,
          userText: "Continue fixing the typecheck error.",
          attachments: [],
          providerThread: targetProviderThread,
          nativeContextEstimate: 0,
          modelContextWindow: 200_000,
        });
        const delivered = yield* deliverContextHandoffs({
          handoffs: [handoff],
          providerThread: targetProviderThread,
          budget: deliveryBudget,
          alreadyDeliveredItemIds: new Set(),
          persist: () => Effect.void,
        });
        assert.isAtMost(delivered.historyCost, deliveryBudget);
        assert.include(delivered.context, "Structured Handoff Checkpoint:");
        assert.include(delivered.context, "PR #523");
        assert.notInclude(delivered.context, "ghp_1234567890abcdefghij123456");

        // Superseded older file_change item is recorded in omittedItemIds instead of duplicated inline.
        assert.include(handoff.history?.omittedItemIds ?? [], TurnItemId.make("turn-item:f1"));
        assert.isFalse(
          (handoff.history?.messages ?? []).some(
            (msg) => msg.itemId === TurnItemId.make("turn-item:f1"),
          ),
        );
      }),
  );
});
