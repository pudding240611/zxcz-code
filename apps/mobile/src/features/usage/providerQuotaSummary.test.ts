import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitSourceId,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveProviderQuotaSummary } from "./providerQuotaSummary";

const checkedAt = "2026-12-28T06:00:00.000Z";

function makeProvider(
  instanceId: string,
  driver: string,
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  } as ServerProvider;
}

function makeServerConfig(
  providers: ReadonlyArray<ServerProvider>,
  overrides: Partial<ServerConfig> = {},
): ServerConfig {
  return {
    providers,
    settings: DEFAULT_SERVER_SETTINGS,
    usageLimitSources: [],
    ...overrides,
  } as ServerConfig;
}

describe("resolveProviderQuotaSummary", () => {
  it("reports tightest subscription quota window, warning tone, and auto-failover state", () => {
    const primary = makeProvider("codex", "codex", {
      usageLimits: {
        checkedAt,
        windows: [
          { id: "session", kind: "session", label: "5-hour", usedPercent: 40 },
          { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 85 },
        ],
      },
    });
    const backup = makeProvider("codex-2", "codex");
    const config = makeServerConfig([primary, backup], {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [primary.instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            billingKind: "subscription",
            routingPriority: 10,
            autoRedeemResetCredits: true,
          },
        } as ServerConfig["settings"]["providerInstances"],
        modelOrchestration: {
          ...DEFAULT_SERVER_SETTINGS.modelOrchestration,
          primaryOrchestratorFallbacks: [
            {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-sonnet-4-6",
            },
          ],
        },
      },
    });

    const summary = resolveProviderQuotaSummary({
      provider: primary,
      serverConfig: config,
      locale: "en-US",
    });

    expect(summary).toMatchObject({
      hasData: true,
      headline: "15% left",
      tone: "warning",
      billingKind: "subscription",
      remainingPercent: 15,
      routingPriority: 10,
      autoRedeemEnabled: true,
      peerAccountCount: 1,
      fallbackModelCount: 1,
      failoverText: "Auto-failover · 1 backup accounts · 1 fallback models",
    });
  });

  it("formats balance relay HTTP quota accounts and marks low balance critical", () => {
    const relayProvider = makeProvider("claude-relay", "claudeAgent");
    const config = makeServerConfig([relayProvider], {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [relayProvider.instanceId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            billingKind: "balance_relay",
          },
        } as ServerConfig["settings"]["providerInstances"],
      },
      usageLimitSources: [
        {
          id: UsageLimitSourceId.make("relay-1"),
          kind: "http",
          label: "Relay",
          checkedAt,
          accounts: [],
          quotaAccounts: [
            {
              id: "acct-1",
              label: "Main Relay",
              providerInstanceId: relayProvider.instanceId,
              remainingBalanceUsd: 4,
              totalBalanceUsd: 100,
              windows: [{ id: "balance", kind: "other", label: "Balance", usedPercent: 96 }],
            },
          ],
        },
      ],
    });

    const summary = resolveProviderQuotaSummary({
      provider: relayProvider,
      serverConfig: config,
      locale: "en-US",
    });

    expect(summary).toMatchObject({
      hasData: true,
      headline: "$4.00 / $100.00",
      balanceText: "$4.00 / $100.00",
      tone: "critical",
      billingKind: "balance_relay",
      remainingPercent: 4,
      autoRedeemEnabled: false,
    });
  });
});
