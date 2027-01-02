import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type { TurnTelemetrySnapshot } from "@t3tools/client-runtime/turn-telemetry";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ThreadTelemetryFloatingPill, ThreadTelemetryHud } from "./ThreadTelemetryHud";

const codexId = ProviderInstanceId.make("codex");
const codexDriver = ProviderDriverKind.make("codex");

const sampleProvider: ServerProvider = {
  instanceId: codexId,
  driver: codexDriver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-01T10:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  usageLimits: {
    checkedAt: "2026-12-01T10:00:00.000Z",
    windows: [
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent: 20,
        windowDurationMins: 300,
      },
    ],
  },
};

const sampleContext: ContextWindowSnapshot = {
  usedTokens: 130_000,
  totalProcessedTokens: null,
  maxTokens: 512_000,
  remainingTokens: 382_000,
  usedPercentage: 25.4,
  remainingPercentage: 74.6,
  inputTokens: 120_000,
  cachedInputTokens: 117_360,
  outputTokens: 1_460,
  reasoningOutputTokens: 300,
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

const sampleTelemetry: TurnTelemetrySnapshot = {
  runningCount: 0,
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

it("returns nothing when telemetry, context window, and quotas are absent", async () => {
  await using screen = await render(<ThreadTelemetryHud />);
  expect(screen.container.querySelector("[data-thread-telemetry-hud]")).toBeNull();
});

it("opens the verification link for the thread's Antigravity account", async () => {
  const actionUrl = "https://accounts.google.com/verify?state=thread";
  const instanceId = ProviderInstanceId.make("antigravity");
  const provider: ServerProvider = {
    ...sampleProvider,
    instanceId,
    driver: ProviderDriverKind.make("antigravity"),
    quotaMode: "provider_reported",
    usageLimits: {
      checkedAt: sampleProvider.checkedAt,
      windows: [],
      unavailable: {
        reason: "probeFailed",
        diagnosticCode: "antigravity_account_verification_required",
        actionUrl,
      },
    },
  };
  await using screen = await render(
    <ThreadTelemetryHud
      providerInstanceId={instanceId}
      providers={[sampleProvider, provider]}
      showContext={false}
    />,
  );
  using open = vi.spyOn(window, "open").mockReturnValue(null);
  await screen.getByRole("button", { name: "Verify account" }).click();
  expect(open).toHaveBeenCalledWith(actionUrl, "_blank", "noopener,noreferrer");
});

it("renders metric tiles, segmented context bar, and quota mini-cards", async () => {
  await using screen = await render(
    <ThreadTelemetryHud
      providerInstanceId={codexId}
      model="gpt-5.4"
      providers={[sampleProvider]}
      sources={[]}
      contextWindow={sampleContext}
      telemetry={sampleTelemetry}
    />,
  );

  await expect.element(page.getByText("146")).toBeVisible();
  await expect.element(page.getByText("tok/s")).toBeVisible();
  await expect.element(page.getByText("7.2")).toBeVisible();
  await expect.element(page.getByText("97.8%")).toBeVisible();
  await expect.element(page.getByText("$0.042")).toBeVisible();
  await expect.element(page.getByText("25.4%")).toBeVisible();
  await expect.element(page.getByText("80%")).toBeVisible();
  const usageLink = screen.container.querySelector('a[href="/usage"]');
  expect(usageLink).not.toBeNull();
});

it("renders compact floating status pill and expands the wide HUD popover", async () => {
  const host = document.createElement("div");
  host.style.cssText = "position: relative; width: 900px; height: 480px;";
  document.body.append(host);
  try {
    await using _screen = await render(
      <ThreadTelemetryFloatingPill
        bottom={16}
        providerInstanceId={codexId}
        model="gpt-5.4"
        providers={[sampleProvider]}
        sources={[]}
        contextWindow={sampleContext}
        telemetry={sampleTelemetry}
      />,
      { container: host },
    );

    await expect.element(page.getByText("0 running")).toBeVisible();
    await expect.element(page.getByText("146 t/s")).toBeVisible();
    await expect.element(page.getByText("7.2s")).toBeVisible();
    await expect.element(page.getByText("97.8%")).toBeVisible();

    await page.getByRole("button", { name: /Telemetry and quotas/ }).click();
    await expect.element(page.getByText("Live speed")).toBeVisible();
    await expect.element(page.getByText("Turn cost")).toBeVisible();
  } finally {
    host.remove();
  }
});

it("respects showContext=false and showQuotas=false visibility flags", async () => {
  await using screen = await render(
    <ThreadTelemetryHud
      providerInstanceId={codexId}
      model="gpt-5.4"
      providers={[sampleProvider]}
      sources={[]}
      contextWindow={sampleContext}
      telemetry={sampleTelemetry}
      showContext={false}
      showQuotas={false}
    />,
  );

  await expect.element(page.getByText("146")).toBeVisible();
  expect(screen.container.textContent).not.toContain("Context window");
  expect(screen.container.querySelector('a[href="/usage"]')).toBeNull();
});

it("omits unavailable metric placeholders from the compact floating pill", async () => {
  const host = document.createElement("div");
  host.style.cssText = "position: relative; width: 900px; height: 480px;";
  document.body.append(host);
  try {
    await using _screen = await render(
      <ThreadTelemetryFloatingPill
        bottom={16}
        contextWindow={sampleContext}
        telemetry={{
          ...sampleTelemetry,
          runningCount: 1,
          tps: null,
          cacheHitPercent: null,
          turnCostUsd: null,
        }}
      />,
      { container: host },
    );

    const pill = host.querySelector("[data-chat-telemetry-pill]");
    expect(pill?.textContent).toContain("7.2s");
    expect(pill?.textContent).toContain("25%");
    expect(pill?.textContent).not.toContain("- t/s");
    expect(pill?.textContent).not.toContain("-%");
  } finally {
    host.remove();
  }
});
