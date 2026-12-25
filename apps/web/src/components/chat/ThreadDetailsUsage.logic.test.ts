import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageLimitSourceSnapshot,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  poolSources,
  resolveThreadDetailsLimits,
  resolveThreadHttpQuotas,
} from "./ThreadDetailsUsage.logic";

const now = Date.parse("2026-10-30T12:00:00.000Z");
const checkedAt = "2026-10-30T11:59:00.000Z";
const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("claudeAgent");

function limitsAt(usedPercent: number): ServerProviderUsageLimits {
  return {
    checkedAt,
    windows: [
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent,
        windowDurationMins: 300,
        resetsAt: "2026-10-30T13:17:00.000Z",
      },
    ],
  };
}

const unsupported: ServerProviderUsageLimits = {
  checkedAt,
  windows: [],
  unavailable: { reason: "unsupported" },
};

function claudeInstance(usageLimits: ServerProviderUsageLimits): ServerProvider {
  return {
    instanceId,
    driver: claude,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      type: "customEndpoint",
      label: "Custom API endpoint",
      endpoint: "http://127.0.0.1:8317",
    },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits,
  };
}

interface HubAccountInput {
  readonly id: string;
  readonly driver?: ProviderDriverKind;
  readonly models?: readonly string[];
  readonly limits: ServerProviderUsageLimits;
}

function hub(
  label: string,
  accounts: readonly HubAccountInput[],
  origin = "http://127.0.0.1:8317",
): UsageLimitSourceSnapshot {
  return {
    id: UsageLimitSourceId.make(label),
    kind: "cliproxy",
    label,
    origin,
    checkedAt,
    accounts: accounts.map((account) => ({
      id: account.id,
      driver: account.driver ?? claude,
      ...(account.models ? { models: account.models } : {}),
      usageLimits: account.limits,
    })),
  };
}

function shown(
  own: ServerProviderUsageLimits,
  sources: readonly UsageLimitSourceSnapshot[],
  model: string | null,
) {
  const resolved = resolveThreadDetailsLimits(
    instanceId,
    model,
    [claudeInstance(own)],
    sources,
    now,
  );
  if (resolved?.kind !== "pool") return resolved;
  return {
    kind: resolved.kind,
    rows: resolved.windows.map((window) => ({
      label: window.label,
      left: window.remainingPercent,
      accounts: window.members.length,
      from: poolSources(window),
    })),
  };
}

describe("resolveThreadDetailsLimits", () => {
  it("uses only Antigravity's selected reading when snapshots include a previous mode", () => {
    const provider = {
      ...claudeInstance(limitsAt(10)),
      driver: ProviderDriverKind.make("antigravity"),
      usageEstimate: {
        scope: "environment_local",
        state: "estimated",
        confidence: "medium",
        usedPercent: 65,
        localCalls: 14,
        localTokens: 4230,
        calibrationCycles: 3,
        reset: { kind: "unknown" },
        updatedAt: checkedAt,
      },
    } as const;
    const resolve = (quotaMode: ServerProvider["quotaMode"]) =>
      resolveThreadDetailsLimits(instanceId, null, [{ ...provider, quotaMode }], [], now);
    expect(resolve("local_estimate")).toEqual({
      kind: "estimate",
      estimate: provider.usageEstimate,
    });
    expect(resolve("provider_reported")).toEqual({
      kind: "instance",
      limits: provider.usageLimits,
    });
    expect(resolve("off")).toBeNull();
  });

  it("uses a saved mapping to another host and shows when the link can no longer report", () => {
    const selected = hub(
      "Management",
      [{ id: "seat", limits: limitsAt(70) }],
      "https://management.test",
    );
    const legacy = hub("Model route", [{ id: "seat", limits: limitsAt(10) }]);
    const provider = {
      ...claudeInstance(unsupported),
      quotaMode: "linked_source",
      linkedUsageSourceId: selected.id,
    } as const;
    const resolve = (sources: readonly UsageLimitSourceSnapshot[]) =>
      resolveThreadDetailsLimits(instanceId, null, [provider], sources, now);
    expect(resolve([legacy, selected])).toMatchObject({
      kind: "pool",
      windows: [{ remainingPercent: 30 }],
    });
    expect(resolve([legacy, { ...selected, paused: true }])).toEqual({
      kind: "linkIssue",
      issue: "paused",
    });
    expect(resolve([legacy, { ...selected, error: "Failed to connect" }])).toEqual({
      kind: "linkIssue",
      issue: "unavailable",
    });
    expect(resolve([legacy])).toEqual({ kind: "linkIssue", issue: "missing" });
    expect(
      resolveThreadDetailsLimits(
        instanceId,
        null,
        [claudeInstance(unsupported)],
        [legacy, { ...legacy, id: UsageLimitSourceId.make("duplicate") }],
        now,
      ),
    ).toEqual({ kind: "linkIssue", issue: "ambiguous" });
  });
  it("keeps an instance's failed reading instead of a hub it is not sent to", () => {
    const failed: ServerProviderUsageLimits = {
      checkedAt,
      windows: [],
      unavailable: { reason: "probeFailed" },
    };
    const direct = { ...claudeInstance(failed), auth: { status: "authenticated" as const } };
    const elsewhere = claudeInstance(unsupported);
    const readableHub = hub("Hub", [{ id: "a.json", limits: limitsAt(20) }]);
    const otherHub = hub("Other", [{ id: "a.json", limits: limitsAt(20) }], "http://hub");
    expect(resolveThreadDetailsLimits(instanceId, null, [direct], [readableHub], now)).toEqual({
      kind: "instance",
      limits: failed,
    });
    expect(resolveThreadDetailsLimits(instanceId, null, [elsewhere], [otherHub], now)).toEqual({
      kind: "instance",
      limits: unsupported,
    });
  });

  it("pools only the accounts the hub routes the model to, even of another driver", () => {
    const sources = [
      hub("Hub", [
        { id: "a.json", models: ["claude-opus-5-5"], limits: limitsAt(10) },
        { id: "c.json", driver: codex, models: ["gpt-5.6-sol"], limits: limitsAt(30) },
      ]),
    ];
    expect(shown(unsupported, sources, "gpt-5.6-sol[1m]")).toEqual({
      kind: "pool",
      rows: [{ label: "Session", left: 70, accounts: 1, from: { hubs: ["Hub"], signedIn: false } }],
    });
  });
});

describe("resolveThreadHttpQuotas", () => {
  it("shows only the quota accounts bound to the thread's provider instance", () => {
    const window = { id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 35 } as const;
    const source: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("quota"),
      kind: "http",
      label: "Quota server",
      checkedAt,
      accounts: [],
      quotaAccounts: [
        { id: "bound", label: "Work plan", providerInstanceId: instanceId, windows: [window] },
        { id: "unbound", label: "Unbound", windows: [window] },
        {
          id: "other",
          label: "Other plan",
          providerInstanceId: ProviderInstanceId.make("other"),
          windows: [window],
        },
      ],
    };
    expect(
      resolveThreadHttpQuotas(instanceId, [source]).map((quota) => quota.accountLabel),
    ).toEqual(["Work plan"]);
    expect(resolveThreadHttpQuotas(null, [source])).toEqual([]);
  });

  it("ignores quotaMode for relays, excludes Antigravity, and includes balance metadata", () => {
    const balanceWindow = {
      id: "balance",
      kind: "other",
      label: "Balance",
      usedPercent: 25,
    } as const;
    const unlimitedWindow = {
      id: "balance",
      kind: "other",
      label: "Balance",
      usedPercent: 0,
    } as const;
    const source: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("relay"),
      kind: "http",
      label: "Relay",
      checkedAt,
      accounts: [],
      quotaAccounts: [
        {
          id: "paid",
          label: "Paid relay",
          providerInstanceId: instanceId,
          remainingBalanceUsd: 75,
          totalBalanceUsd: 100,
          windows: [balanceWindow],
        },
        {
          id: "unlimited",
          label: "Unlimited relay",
          providerInstanceId: instanceId,
          windows: [unlimitedWindow],
        },
      ],
    };
    const offClaude: ServerProvider = { ...claudeInstance(unsupported), quotaMode: "off" };
    expect(resolveThreadHttpQuotas(offClaude, [source])).toEqual([
      {
        key: JSON.stringify(["relay", "paid", "balance"]),
        accountLabel: "Paid relay",
        window: balanceWindow,
        remainingBalanceUsd: 75,
        totalBalanceUsd: 100,
      },
      {
        key: JSON.stringify(["relay", "unlimited", "balance"]),
        accountLabel: "Unlimited relay",
        window: unlimitedWindow,
        unlimited: true,
      },
    ]);
    const agy: ServerProvider = {
      ...offClaude,
      driver: ProviderDriverKind.make("antigravity"),
    };
    expect(resolveThreadHttpQuotas(agy, [source])).toEqual([]);
  });
});
