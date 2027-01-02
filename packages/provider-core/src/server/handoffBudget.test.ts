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
  prepareReferenceFirstHistory,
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

  it("compacts verbose command output, unified diffs, duplicate code blocks, and repeated file changes into reference-first summaries", () => {
    const repeatedFileSnippet = Array.from(
      { length: 10 },
      (_, idx) => `export const line${idx} = "apps/server/src/mcp/McpHttpServer.ts:${idx}";`,
    ).join("\n");
    const hugeDiff = [
      "diff --git a/apps/server/src/mcp/McpHttpServer.ts b/apps/server/src/mcp/McpHttpServer.ts",
      "index 1111111..2222222 100644",
      "--- a/apps/server/src/mcp/McpHttpServer.ts",
      "+++ b/apps/server/src/mcp/McpHttpServer.ts",
      "@@ -1,20 +1,20 @@",
      ...Array.from({ length: 40 }, (_, i) => `+const addedLine${i} = ${i};`),
      ...Array.from({ length: 20 }, (_, i) => `-const removedLine${i} = ${i};`),
    ].join("\n");
    const bigFailingLog = [
      ...Array.from({ length: 80 }, (_, i) => `info step ${i} checking modules...`),
      "FAIL apps/server/src/mcp/McpToolExposure.test.ts",
      "AssertionError: expected tool order to be deterministic on branch feat/prompt-cache-and-handoff-efficiency (commit e3dd7fc176, PR #523)",
      "    at apps/server/src/mcp/McpToolExposure.ts:133:12",
    ].join("\n");

    const items: ReadonlyArray<OrchestrationV2TurnItem> = [
      {
        ...base("u-ref", 1),
        type: "user_message",
        messageId: MessageId.make("msg:u-ref"),
        text: "Fix prompt cache determinism on branch feat/prompt-cache-and-handoff-efficiency based on PR #523 (commit e3dd7fc176).",
        createdBy: "user",
        creationSource: "web",
        inputIntent: "turn_start",
        attachments: [],
      },
      {
        ...base("f-old", 2),
        type: "file_change",
        fileName: "apps/server/src/mcp/McpHttpServer.ts",
        changes: [{ path: "apps/server/src/mcp/McpHttpServer.ts", operation: "update" }],
      },
      {
        ...base("a-dup-1", 3),
        type: "assistant_message",
        messageId: MessageId.make("msg:a-dup-1"),
        text: `First paste:\n\`\`\`ts\n${repeatedFileSnippet}\n\`\`\`\n\nAnd diff:\n${hugeDiff}`,
        streaming: false,
      },
      {
        ...base("c-fail", 4, "failed"),
        type: "command_execution",
        input: "vp test run apps/server/src/mcp/McpToolExposure.test.ts",
        exitCode: 1,
        output: bigFailingLog,
      },
      {
        ...base("f-new", 5),
        type: "file_change",
        fileName: "apps/server/src/mcp/McpHttpServer.ts",
        changes: [
          { path: "apps/server/src/mcp/McpHttpServer.ts", operation: "update" },
          { path: "apps/server/src/mcp/McpToolExposure.ts", operation: "update" },
        ],
      },
      {
        ...base("a-dup-2", 6),
        type: "assistant_message",
        messageId: MessageId.make("msg:a-dup-2"),
        text: `Latest paste:\n\`\`\`ts\n${repeatedFileSnippet}\n\`\`\``,
        streaming: false,
      },
      {
        ...base("todo-1", 7),
        type: "todo_list",
        planId: "plan:1" as never,
        steps: [
          { id: "s1", text: "Sort tools/list output", status: "completed" },
          { id: "s2", text: "Add reference-first handoff tests", status: "running" },
        ],
      },
    ];

    const compacted = prepareReferenceFirstHistory(items);
    expect(compacted.supersededItemIds).toEqual([TurnItemId.make("item:f-old")]);
    expect(compacted.compactedCount).toBeGreaterThanOrEqual(3);

    const serializedCompacted = compacted.messages.map((m) => m.text).join("\n");
    const rawSize = repeatedFileSnippet.length * 2 + hugeDiff.length + bigFailingLog.length;
    expect(serializedCompacted.length).toBeLessThan(rawSize * 0.45);
    expect(serializedCompacted).toContain("Duplicate ts block omitted");
    expect(serializedCompacted).toContain("Diff omitted");
    expect(serializedCompacted).toContain("apps/server/src/mcp/McpHttpServer.ts");
    expect(serializedCompacted).toContain("AssertionError:");
    expect(serializedCompacted).toContain(
      'thread_read(threadId="thread:handoff-struct", itemId="item:c-fail", view="activity")',
    );

    const checkpoint = buildStructuredHandoffCheckpoint({ items });
    expect(checkpoint).toContain("apps/server/src/mcp/McpHttpServer.ts");
    expect(checkpoint).toContain("apps/server/src/mcp/McpToolExposure.ts");
    expect(checkpoint).toContain("PR #523");
    expect(checkpoint).toContain("commit e3dd7fc176");
    expect(checkpoint).toContain("feat/prompt-cache-and-handoff-efficiency");
    expect(checkpoint).toContain("AssertionError:");
    expect(checkpoint).toContain("Add reference-first handoff tests");
  });

  it("handles thousands of unclosed fences linearly without stack overflow and scrubs credentials/thinking before truncation", () => {
    const unclosedFenceBomb = Array.from({ length: 3_000 }, (_, i) => `\`\`\`ts\nline ${i}`).join(
      "\n",
    );
    const tailThinkingAndSecret = [
      "x".repeat(2_200),
      "Authorization: Bearer sk-secret-token-1234567890abcdef",
      "git clone https://bot:supersecret@git.example.com/org/repo.git",
      "<thinking>SECRET_TAIL_THINKING_BODY_DO_NOT_LEAK</thinking>",
    ].join("\n");

    const items: ReadonlyArray<OrchestrationV2TurnItem> = [
      {
        ...base("a-unclosed", 1),
        type: "assistant_message",
        messageId: MessageId.make("msg:a-unclosed"),
        text: unclosedFenceBomb,
        streaming: false,
      },
      {
        ...base("c-secret-fail", 2, "failed"),
        type: "command_execution",
        input:
          "curl -H 'Authorization: Bearer sk-secret-token-1234567890abcdef' https://api.example.com",
        exitCode: 1,
        output: tailThinkingAndSecret,
      },
      {
        ...base("c-orphan", 3, "running"),
        type: "command_execution",
        input: "export API_KEY=ghp_1234567890abcdefghij123456 && deploy",
        output: "SECRET_ORPHAN_OUTPUT",
      },
    ];

    const compacted = prepareReferenceFirstHistory(sanitizeItemsForCrossAccountHandoff(items));
    const joined = compacted.messages.map((m) => m.text).join("\n");
    expect(joined).not.toContain("sk-secret-token-1234567890abcdef");
    expect(joined).not.toContain("supersecret");
    expect(joined).not.toContain("SECRET_TAIL_THINKING_BODY_DO_NOT_LEAK");
    expect(joined).not.toContain("SECRET_ORPHAN_OUTPUT");

    const checkpoint = buildStructuredHandoffCheckpoint({ items });
    expect(checkpoint).not.toContain("sk-secret-token-1234567890abcdef");
    expect(checkpoint).not.toContain("ghp_1234567890abcdefghij123456");
    expect(checkpoint).not.toContain("SECRET_TAIL_THINKING_BODY_DO_NOT_LEAK");
    expect(checkpoint).not.toContain("SECRET_ORPHAN_OUTPUT");
  });

  it("strips multiline thinking before extracting Constraints, redacts error failure.message, scrubs 64k continuous strings linearly, and preserves completed file_change over failed attempts", () => {
    const longAlpha = "A".repeat(64_000);
    const items: ReadonlyArray<OrchestrationV2TurnItem> = [
      {
        ...base("u-multiline-think", 1),
        type: "user_message",
        messageId: MessageId.make("msg:u-multiline-think"),
        text: [
          "Fix the proxy retry handler.",
          "<thinking>",
          "We must never leak the first private note.",
          "<thought>Nested private note.</thought>",
          "We must never leak the last private note.",
          "</thinking>",
          "Must keep backward compatibility.",
        ].join("\n"),
        createdBy: "user",
        creationSource: "web",
        inputIntent: "turn_start",
        attachments: [],
      },
      {
        ...base("err-cred", 2, "failed"),
        type: "error",
        failure: {
          class: "provider_error",
          code: "provider_error",
          message:
            'Proxy failed via https://proxyuser:proxypass@proxy.internal:8080 with token sk-err-secret-1234567890abcdef, {"password": "local-fixture-secret"}; https://fixture-userinfo@git.internal/repo',
          retryable: false,
        },
      },
      {
        ...base("c-diag-past-2k", 3, "failed"),
        type: "command_execution",
        input: "vp run typecheck",
        exitCode: 1,
        output: [
          longAlpha,
          "https://ciuser:cisecret@git.internal/org/repo.git",
          "AssertionError: auth failed for https://diaguser:diagsecret@api.internal/v1 with api_key=ghp_1234567890abcdefghij999999",
        ].join("\n"),
      },
      {
        ...base("fc-completed", 4, "completed"),
        type: "file_change",
        fileName: "src/shared.ts",
        changes: [{ path: "src/shared.ts", operation: "update" }],
      },
      {
        ...base("fc-failed", 5, "failed"),
        type: "file_change",
        fileName: "src/shared.ts",
        changes: [{ path: "src/shared.ts", operation: "update" }],
      },
      {
        ...base("fc-other-thread", 6, "completed"),
        threadId: ThreadId.make("thread:other-source"),
        type: "file_change",
        fileName: "src/shared.ts",
        changes: [{ path: "src/shared.ts", operation: "update" }],
      },
    ];

    const compacted = prepareReferenceFirstHistory(sanitizeItemsForCrossAccountHandoff(items));
    const checkpoint = buildStructuredHandoffCheckpoint({ items });

    const joined = compacted.messages.map((m) => m.text).join("\n");
    // 1. Multiline thinking with "must" never leaks into Constraints or history.
    expect(checkpoint).toContain("Must keep backward compatibility.");
    expect(checkpoint).not.toContain("private note");
    expect(joined).not.toContain("private note");

    // 2. Error failure.message credentials are redacted.
    expect(joined).not.toContain("proxypass");
    expect(joined).not.toContain("sk-err-secret-1234567890abcdef");
    expect(joined).not.toContain("local-fixture-secret");
    expect(joined).not.toContain("fixture-userinfo");
    expect(joined).toContain("https://[REDACTED]@proxy.internal:8080");

    // 3. Diagnostic line past 2,000 chars selected into checkpoint is redacted.
    expect(checkpoint).toContain("AssertionError:");
    expect(checkpoint).not.toContain("diagsecret");
    expect(checkpoint).not.toContain("cisecret");
    expect(checkpoint).not.toContain("ghp_1234567890abcdefghij999999");

    // 4. Earlier completed file_change is NOT erased by later failed attempt, and cross-thread edit is preserved.
    const keptFileChangeIds = compacted.messages
      .filter((m) => m.kind === "file_change")
      .map((m) => m.itemId);
    expect(keptFileChangeIds).toContain(TurnItemId.make("item:fc-completed"));
    expect(keptFileChangeIds).toContain(TurnItemId.make("item:fc-failed"));
    expect(keptFileChangeIds).toContain(TurnItemId.make("item:fc-other-thread"));
  });
});
