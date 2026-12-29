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
});
