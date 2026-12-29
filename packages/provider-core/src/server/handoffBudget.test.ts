import { describe, expect, it } from "@effect/vitest";
import { MessageId, ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  buildQuotaContinuationPrompt,
  buildStructuredHandoffCheckpoint,
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffTokenCapConfig,
  sanitizeItemsForCrossAccountHandoff,
} from "./handoffBudget.ts";

const readCap = (env: Record<string, string>) =>
  handoffTokenCapConfig.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))));

describe("handoffTokenCapConfig", () => {
  it.effect("reads ZXCZ_CONTEXT_HANDOFF_TOKEN_CAP and ignores legacy T3CODE_*", () =>
    Effect.gen(function* () {
      expect(yield* readCap({})).toBe(DEFAULT_HANDOFF_TOKEN_CAP);
      expect(yield* readCap({ T3CODE_CONTEXT_HANDOFF_TOKEN_CAP: "24000" })).toBe(
        DEFAULT_HANDOFF_TOKEN_CAP,
      );
      expect(yield* readCap({ ZXCZ_CONTEXT_HANDOFF_TOKEN_CAP: "32000" })).toBe(32_000);
      expect(yield* readCap({ ZXCZ_CONTEXT_HANDOFF_TOKEN_CAP: "  " })).toBe(
        DEFAULT_HANDOFF_TOKEN_CAP,
      );
    }),
  );
});

describe("structured cross-account handoff", () => {
  const now = DateTime.makeUnsafe("2026-12-28T12:00:00.000Z");
  const threadId = ThreadId.make("thread:handoff-struct");
  const base = (
    id: string,
    ordinal: number,
    status: OrchestrationV2TurnItem["status"] = "completed",
  ) => ({
    id: TurnItemId.make(`item:${id}`),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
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

  const sampleItems: ReadonlyArray<OrchestrationV2TurnItem> = [
    {
      ...base("u1", 1),
      type: "user_message",
      messageId: MessageId.make("msg:u1"),
      text: "Implement SQLite quota health store.\nMust never touch workspace/ files.",
      createdBy: "user",
      creationSource: "web",
      inputIntent: "turn_start",
      attachments: [],
    },
    {
      ...base("r1", 2),
      type: "reasoning",
      text: "private reasoning block",
      streaming: false,
    },
    {
      ...base("a1", 3),
      type: "assistant_message",
      messageId: MessageId.make("msg:a1"),
      text: "<thinking>secret chain</thinking>\nWe decided to persist cooldowns in SQLite.",
      streaming: false,
    },
    {
      ...base("f1", 4),
      type: "file_change",
      fileName: "apps/server/src/persistence/QuotaAccountHealthStore.ts",
      changes: [
        { path: "apps/server/src/persistence/QuotaAccountHealthStore.ts", operation: "create" },
      ],
    },
    {
      ...base("c1", 5),
      type: "command_execution",
      input: "vp test run apps/server/src/usage/QuotaRoutingService.test.ts",
      exitCode: 0,
      output: "ok",
    },
    {
      ...base("orphan-tool", 6, "running"),
      type: "dynamic_tool",
      toolName: "edit_file",
      input: { path: "apps/server/src/persistence/QuotaAccountHealthStore.ts" },
    },
    {
      ...base("err1", 7, "failed"),
      type: "error",
      failure: {
        class: "usage_limit",
        code: "usage_limit",
        message: "5-hour usage limit reached",
        retryable: false,
      },
    },
  ];

  it("strips reasoning items, inline thinking tags, and orphan running tool calls", () => {
    const sanitized = sanitizeItemsForCrossAccountHandoff(sampleItems);
    expect(sanitized.some((item) => item.type === "reasoning")).toBe(false);
    expect(sanitized.some((item) => item.id === TurnItemId.make("item:orphan-tool"))).toBe(false);
    const assistant = sanitized.find((item) => item.type === "assistant_message");
    expect(assistant?.type === "assistant_message" ? assistant.text : "").toBe(
      "We decided to persist cooldowns in SQLite.",
    );
  });

  it("builds a 6-section structured handoff checkpoint and continuation prompt", () => {
    const checkpoint = buildStructuredHandoffCheckpoint({
      items: sampleItems,
      reason: "5-hour usage limit reached",
    });
    expect(checkpoint).toContain("Goal:");
    expect(checkpoint).toContain("Implement SQLite quota health store.");
    expect(checkpoint).toContain("Constraints:");
    expect(checkpoint).toContain("Must never touch workspace/ files.");
    expect(checkpoint).toContain("Progress:");
    expect(checkpoint).toContain("Done:");
    expect(checkpoint).toContain("In Progress:");
    expect(checkpoint).toContain("Blocked:");
    expect(checkpoint).toContain("Modified Files:");
    expect(checkpoint).toContain("apps/server/src/persistence/QuotaAccountHealthStore.ts");
    expect(checkpoint).toContain("Key Decisions & Errors:");
    expect(checkpoint).toContain("Next Steps:");
    expect(checkpoint).not.toContain("secret chain");

    const prompt = buildQuotaContinuationPrompt({
      items: sampleItems,
      reason: "5-hour usage limit reached",
    });
    expect(prompt).toContain("Structured Handoff Checkpoint:");
    expect(prompt).not.toBe("Continue where you left off.");
  });

  it("preserves all 6 section headings and Next Steps under tight UTF-8 byte budgets with long Chinese text", () => {
    const chineseItems: ReadonlyArray<OrchestrationV2TurnItem> = [
      {
        ...base("zh-u1", 1),
        type: "user_message",
        messageId: MessageId.make("msg:zh-u1"),
        text: "请完成三家原生多账号五小时限额切号、持久化健康冷却表、突发四二九原地保缓存与结构化交接单的全部核心改造并补齐完整集成测试。",
        createdBy: "user",
        creationSource: "web",
        inputIntent: "turn_start",
        attachments: [],
      },
      {
        ...base("zh-u2", 2),
        type: "user_message",
        messageId: MessageId.make("msg:zh-u2"),
        text: "严禁触碰工作区隔离目录与无关模块，必须遵守所有文件边界要求，不能回退历史修复，且必须通过全部门禁校验与静态分析。",
        createdBy: "user",
        creationSource: "web",
        inputIntent: "turn_start",
        attachments: [],
      },
      {
        ...base("zh-a1", 3),
        type: "assistant_message",
        messageId: MessageId.make("msg:zh-a1"),
        text: "我们决定将半开探针租约绑定到具体运行实例并在全部终态精确释放，同时在长中文紧预算下按段落预留字节防止截断下一步计划。",
        streaming: false,
      },
      {
        ...base("zh-f1", 4),
        type: "file_change",
        fileName: "packages/provider-core/src/server/handoffBudget.ts",
        changes: [
          { path: "packages/provider-core/src/server/handoffBudget.ts", operation: "edit" },
          { path: "apps/server/src/usage/QuotaRoutingService.ts", operation: "edit" },
        ],
      },
      {
        ...base("zh-c1", 5),
        type: "command_execution",
        input: "vp test run --maxWorkers 1 packages/provider-core/src/server/handoffBudget.test.ts",
        exitCode: 0,
        output: "passed",
      },
    ];

    for (const maxBytes of [300, 420]) {
      const checkpoint = buildStructuredHandoffCheckpoint({
        items: chineseItems,
        reason: "5h 配额窗口耗尽，准备无感切换到备用原生账号并继续未完成任务",
        maxBytes,
      });
      expect(Buffer.byteLength(checkpoint, "utf8")).toBeLessThanOrEqual(maxBytes);
      expect(Buffer.from(checkpoint, "utf8").toString("utf8")).toBe(checkpoint);
      expect(checkpoint).toContain("## Goal:");
      expect(checkpoint).toContain("## Constraints:");
      expect(checkpoint).toContain("## Progress:");
      expect(checkpoint).toContain("## Modified Files:");
      expect(checkpoint).toContain("## Key Decisions & Errors:");
      expect(checkpoint).toContain("## Next Steps:");
      const nextStepsLine = checkpoint
        .split("\n")
        .find((line) => line.startsWith("## Next Steps:"));
      expect(nextStepsLine).toBeDefined();
      expect(nextStepsLine!.slice("## Next Steps:".length).trim().length).toBeGreaterThan(0);
    }

    // Ultra-tight positive maxBytes (200 bytes) must strictly stay <= 200 UTF-8 bytes without inflating to 256.
    const ultraTight = buildStructuredHandoffCheckpoint({
      items: chineseItems,
      reason: "5h 配额窗口耗尽，准备无感切换到备用原生账号并继续未完成任务",
      maxBytes: 200,
    });
    expect(Buffer.byteLength(ultraTight, "utf8")).toBeLessThanOrEqual(200);
    expect(Buffer.byteLength(ultraTight, "utf8")).toBeGreaterThan(0);
    expect(Buffer.from(ultraTight, "utf8").toString("utf8")).toBe(ultraTight);
  });
});
