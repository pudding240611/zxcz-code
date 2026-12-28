import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type { TurnTelemetrySnapshot } from "@t3tools/client-runtime/turn-telemetry";
import { Atom, AtomRegistry, AsyncResult } from "effect/reactivity";
import { RegistryContext } from "@effect/atom-react";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

const testState = vi.hoisted(() => ({
  nowMinuteCalls: 0,
  quietVisibleReads: 0,
  preferencesAtom: null as unknown,
  quietThreadAtom: null as unknown,
  quietVisibleAtom: null as unknown,
}));

vi.mock("react-native", () => ({
  Pressable: ({ children }: { children: ReactNode }) => <button type="button">{children}</button>,
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: () => null,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../lib/clock", () => ({
  useNowMinuteMs: () => {
    testState.nowMinuteCalls += 1;
    return 0;
  },
}));
vi.mock("../../state/preferences", async () => {
  const { AsyncResult: Result, Atom: AtomMod } = await import("effect/reactivity");
  const prefAtom = AtomMod.make(Result.success({ threadTelemetryEnabled: true }));
  testState.preferencesAtom = prefAtom;
  return { mobilePreferencesAtom: prefAtom };
});
vi.mock("../../state/threads", async () => {
  const { Atom: AtomMod } = await import("effect/reactivity");
  const quietThread = AtomMod.make<unknown>(null);
  const quietVisible = AtomMod.make<ReadonlyArray<unknown>>([]);
  testState.quietThreadAtom = quietThread;
  testState.quietVisibleAtom = quietVisible;
  return {
    environmentThreadDetails: {
      quietThreadAtom: () => quietThread,
      quietVisibleTurnItemsAtom: () =>
        AtomMod.make((get) => {
          testState.quietVisibleReads += 1;
          return get(quietVisible);
        }),
    },
  };
});

import { MobileThreadTelemetryRow, ThreadTelemetryCard } from "./ThreadTelemetryCard";

describe("ThreadTelemetryCard", () => {
  it("renders nothing when telemetry and contextWindow are empty", () => {
    const html = renderToStaticMarkup(
      <ThreadTelemetryCard telemetry={null} contextWindow={null} />,
    );
    expect(html).toBe("");
  });

  it("renders speed, TTFT, cache %, turn cost, and context window breakdown", () => {
    const telemetry: TurnTelemetrySnapshot = {
      runningCount: 1,
      tps: 146,
      ttftSeconds: 7.2,
      cacheHitPercent: 97.8,
      turnCostUsd: 0.042,
      turnCostCurrency: "USD",
      contextUsedTokens: 130_000,
      contextMaxTokens: 512_000,
      contextUsedPercent: 25.4,
      contextSegments: {
        cachedPct: 21,
        cacheCreationPct: 0,
        uncachedPct: 2.4,
        outputPct: 1.5,
        reasoningPct: 0.5,
        otherPct: 0,
      },
      measuredModel: "gpt-5.4",
    };
    const contextWindow: ContextWindowSnapshot = {
      usedTokens: 130_000,
      totalProcessedTokens: null,
      maxTokens: 512_000,
      remainingTokens: 382_000,
      usedPercentage: 25.4,
      remainingPercentage: 74.6,
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      reasoningOutputTokens: null,
      lastUsedTokens: null,
      lastInputTokens: null,
      lastCachedInputTokens: null,
      lastOutputTokens: null,
      lastReasoningOutputTokens: null,
      toolUses: null,
      durationMs: null,
      compactsAutomatically: true,
      autoCompactThreshold: null,
      cost: null,
      updatedAt: "2026-12-01T10:00:17.200Z",
    };

    const html = renderToStaticMarkup(
      <ThreadTelemetryCard telemetry={telemetry} contextWindow={contextWindow} />,
    );

    expect(html).toContain("1 running");
    expect(html).toContain("146");
    expect(html).toContain("tok/s");
    expect(html).toContain("7.2");
    expect(html).toContain("97.8%");
    expect(html).toContain("$0.042");
    expect(html).toContain("25.4% (130k / 512k)");
  });

  it("does not subscribe to thread telemetry state or minute clock when disabled", () => {
    const registry = AtomRegistry.make();
    const prefAtom = testState.preferencesAtom as Atom.Writable<AsyncResult.AsyncResult<unknown>>;
    const quietThreadAtom = testState.quietThreadAtom as Atom.Writable<unknown>;
    const threadRef = {
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
    };

    try {
      testState.nowMinuteCalls = 0;
      testState.quietVisibleReads = 0;
      registry.set(prefAtom, AsyncResult.success({ threadTelemetryEnabled: false }));

      const disabledHtml = renderToStaticMarkup(
        <RegistryContext.Provider value={registry}>
          <MobileThreadTelemetryRow threadRef={threadRef} />
        </RegistryContext.Provider>,
      );
      expect(disabledHtml).toBe("");
      expect(testState.nowMinuteCalls).toBe(0);
      expect(testState.quietVisibleReads).toBe(0);

      // Enabling telemetry mounts the inner row and subscribes to quiet thread atoms.
      registry.set(quietThreadAtom, {
        environmentId: threadRef.environmentId,
        projection: {
          thread: { activeProviderThreadId: null },
          runs: [
            {
              id: RunId.make("run-1"),
              ordinal: 1,
              status: "running",
              activeAttemptId: null,
              providerThreadId: null,
              requestedAt: "2026-12-01T10:00:00.000Z",
              startedAt: "2026-12-01T10:00:00.000Z",
              workStartedAt: null,
              completedAt: null,
              modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            },
          ],
          providerThreads: [],
          providerTurns: [],
          subagents: [],
        },
      });
      registry.set(prefAtom, AsyncResult.success({ threadTelemetryEnabled: true }));

      const enabledHtml = renderToStaticMarkup(
        <RegistryContext.Provider value={registry}>
          <MobileThreadTelemetryRow threadRef={threadRef} />
        </RegistryContext.Provider>,
      );
      expect(testState.nowMinuteCalls).toBeGreaterThan(0);
      expect(testState.quietVisibleReads).toBeGreaterThan(0);
      expect(enabledHtml).toContain("1 running");
    } finally {
      registry.dispose();
    }
  });
});
