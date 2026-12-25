import { assert, describe, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitSourceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as QuotaRoutingService from "./QuotaRoutingService.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const iso = (offsetHours: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(NOW + offsetHours * 3_600_000));

const codexDriver = ProviderDriverKind.make("codex");
const claudeDriver = ProviderDriverKind.make("claudeAgent");
const agyDriver = ProviderDriverKind.make("antigravity");
const projectId = ProjectId.make("project:quota-routing");

function makeProvider(input: {
  readonly id: string;
  readonly driver: ProviderDriverKind;
  readonly models: ReadonlyArray<ServerProvider["models"][number]>;
  readonly windows?: ReadonlyArray<ServerProviderUsageWindow>;
  readonly resetCredits?: NonNullable<ServerProvider["usageLimits"]>["resetCredits"];
  readonly checkedAtOffsetHours?: number;
  readonly email?: string;
  readonly workspaceId?: string;
  readonly fingerprint?: string;
  readonly quotaMode?: ServerProvider["quotaMode"];
  readonly linkedUsageSourceId?: UsageLimitSourceId;
  readonly endpoint?: string;
  readonly runtimePaths?: ServerProvider["runtimePaths"];
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.id),
    driver: input.driver,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: {
      status: "authenticated",
      ...(input.email === undefined ? {} : { email: input.email }),
      ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
      ...(input.endpoint === undefined ? {} : { endpoint: input.endpoint }),
    },
    checkedAt: iso(0),
    models: input.models,
    slashCommands: [],
    skills: [],
    ...(input.quotaMode === undefined ? {} : { quotaMode: input.quotaMode }),
    ...(input.linkedUsageSourceId === undefined
      ? {}
      : { linkedUsageSourceId: input.linkedUsageSourceId }),
    ...(input.runtimePaths === undefined ? {} : { runtimePaths: input.runtimePaths }),
    ...(input.windows === undefined
      ? {}
      : {
          usageLimits: {
            checkedAt: iso(input.checkedAtOffsetHours ?? 0),
            windows: [...input.windows],
            ...(input.fingerprint === undefined
              ? {}
              : { credentialFingerprint: input.fingerprint }),
            ...(input.resetCredits === undefined ? {} : { resetCredits: input.resetCredits }),
          },
        }),
  };
}

const opusModel: ServerProvider["models"][number] = {
  slug: "claude-opus-5-5",
  name: "Claude Opus 5.5",
  isCustom: false,
  capabilities: {
    optionDescriptors: [
      {
        id: "effort",
        label: "Effort",
        type: "select",
        options: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
          { id: "xhigh", label: "XHigh" },
        ],
      },
    ],
  },
};

const agyOpusModel: ServerProvider["models"][number] = {
  slug: "claude-opus-5-5",
  name: "Claude Opus 5.5",
  isCustom: false,
  capabilities: {
    optionDescriptors: [
      {
        id: "thought_level",
        label: "Thinking",
        type: "select",
        options: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ],
      },
    ],
  },
};

const geminiModel: ServerProvider["models"][number] = {
  slug: "gemini-4-neon",
  name: "Gemini Neon",
  isCustom: false,
  capabilities: null,
};

const fableModel: ServerProvider["models"][number] = {
  slug: "claude-fable-5-2",
  name: "Claude Fable 5.2",
  isCustom: false,
  capabilities: null,
};

describe("QuotaRoutingService pure helpers", () => {
  it("enforces strict 4-tier priority: expiring credit > fast-reset surplus > remaining subscription > balance relay", () => {
    const relay = makeProvider({
      id: "relay",
      driver: claudeDriver,
      models: [opusModel],
      windows: [
        { id: "five_hour", kind: "session", label: "Session", usedPercent: 0, resetsAt: iso(1) },
      ],
    });
    const tier3NearLimit = makeProvider({
      id: "sub_near_limit",
      driver: claudeDriver,
      models: [opusModel],
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent: 95,
          resetsAt: iso(4),
          windowDurationMins: 300,
        },
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 10,
          resetsAt: iso(100),
          windowDurationMins: 10_080,
        },
      ],
    });
    const tier3FreshIdle = makeProvider({
      id: "sub_fresh_idle",
      driver: claudeDriver,
      models: [opusModel],
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent: 0,
          resetsAt: iso(5),
          windowDurationMins: 300,
        },
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 0,
          resetsAt: iso(168),
          windowDurationMins: 10_080,
        },
      ],
    });
    const tier3Unknown = makeProvider({
      id: "sub_unknown",
      driver: claudeDriver,
      models: [opusModel],
    });
    const tier2Surplus = makeProvider({
      id: "sub_fast_reset",
      driver: claudeDriver,
      models: [opusModel],
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent: 20,
          resetsAt: iso(3),
          windowDurationMins: 300,
        },
        // Elapsed ~71% (48h left of 168h), used 20% -> surplus 51%.
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 20,
          resetsAt: iso(48),
          windowDurationMins: 10_080,
        },
      ],
    });
    const tier1Expiring = makeProvider({
      id: "sub_expiring_card",
      driver: claudeDriver,
      models: [opusModel],
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent: 20,
          resetsAt: iso(4),
          windowDurationMins: 300,
        },
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 30,
          resetsAt: iso(96),
          windowDurationMins: 10_080,
        },
      ],
      resetCredits: {
        availableCount: 1,
        nextExpiresAt: iso(36),
        nextCreditId: "grant-full",
        options: [
          {
            creditId: "grant-full",
            label: "Full reset",
            description: "Full",
            availableCount: 1,
            expiresAt: iso(36),
            windowIds: ["*"],
          },
        ],
      },
    });
    const settings = {
      providerInstances: {
        [relay.instanceId]: {
          driver: claudeDriver,
          billingKind: "balance_relay" as const,
        },
        [tier3NearLimit.instanceId]: { driver: claudeDriver, enabled: true },
        [tier3FreshIdle.instanceId]: { driver: claudeDriver, enabled: true },
        [tier3Unknown.instanceId]: { driver: claudeDriver, enabled: true },
        [tier2Surplus.instanceId]: { driver: claudeDriver, enabled: true },
        [tier1Expiring.instanceId]: { driver: claudeDriver, enabled: true },
      },
      projectSettingsOverrides: {},
    };
    const allIds = new Set(
      [relay, tier3NearLimit, tier3FreshIdle, tier3Unknown, tier2Surplus, tier1Expiring].map(
        (p) => p.instanceId,
      ),
    );
    const ranked = QuotaRoutingService.rankQuotaCandidates({
      model: "claude-opus-5-5",
      providers: [relay, tier3NearLimit, tier3Unknown, tier3FreshIdle, tier2Surplus, tier1Expiring],
      sources: [],
      settings,
      orchestrationCapableInstanceIds: allIds,
      cooldowns: new Map(),
      nowMs: NOW,
      projectId,
    });
    assert.deepEqual(
      ranked.map((r) => [r.provider.instanceId, r.tier]),
      [
        ["sub_expiring_card", 1],
        ["sub_fast_reset", 2],
        ["sub_fresh_idle", 3],
        ["sub_unknown", 3],
        ["sub_near_limit", 3],
        ["relay", 4],
      ],
    );
  });

  it("does not grant Tier 1 for reset credits expiring after natural reset, beyond 48h, or scoped to another model", () => {
    const resetsBeforeExpiry = makeProvider({
      id: "resets_first",
      driver: codexDriver,
      models: [{ slug: "gpt-6.2-sol", name: "GPT-6.2 Sol", isCustom: false, capabilities: null }],
      windows: [
        {
          id: "primary",
          kind: "session",
          label: "Session",
          usedPercent: 10,
          resetsAt: iso(4),
          windowDurationMins: 300,
        },
        {
          id: "secondary",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 10,
          resetsAt: iso(12),
          windowDurationMins: 10_080,
        },
      ],
      resetCredits: { availableCount: 1, nextExpiresAt: iso(24) },
    });
    const farExpiry = makeProvider({
      id: "far_expiry",
      driver: codexDriver,
      models: [{ slug: "gpt-6.2-sol", name: "GPT-6.2 Sol", isCustom: false, capabilities: null }],
      windows: [
        {
          id: "primary",
          kind: "session",
          label: "Session",
          usedPercent: 10,
          resetsAt: iso(4),
          windowDurationMins: 300,
        },
        {
          id: "secondary",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 10,
          resetsAt: iso(120),
          windowDurationMins: 10_080,
        },
      ],
      resetCredits: { availableCount: 1, nextExpiresAt: iso(72) },
    });
    const codexRanked = QuotaRoutingService.rankQuotaCandidates({
      model: "gpt-6.2-sol",
      providers: [resetsBeforeExpiry, farExpiry],
      sources: [],
      settings: {
        providerInstances: {
          [resetsBeforeExpiry.instanceId]: { driver: codexDriver, enabled: true },
          [farExpiry.instanceId]: { driver: codexDriver, enabled: true },
        },
        projectSettingsOverrides: {},
      },
      orchestrationCapableInstanceIds: new Set([
        resetsBeforeExpiry.instanceId,
        farExpiry.instanceId,
      ]),
      cooldowns: new Map(),
      nowMs: NOW,
      projectId,
    });
    assert.isTrue(codexRanked.every((entry) => entry.tier !== 1));

    const fableOnly = makeProvider({
      id: "fable_card",
      driver: claudeDriver,
      models: [opusModel, fableModel],
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent: 20,
          resetsAt: iso(4),
          windowDurationMins: 300,
        },
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 20,
          resetsAt: iso(140),
          windowDurationMins: 10_080,
        },
        {
          id: "seven_day_fable",
          kind: "weekly",
          label: "Weekly · Fable",
          usedPercent: 20,
          resetsAt: iso(140),
          windowDurationMins: 10_080,
        },
      ],
      resetCredits: {
        availableCount: 1,
        nextExpiresAt: iso(24),
        options: [
          {
            creditId: "grant-fable",
            label: "Fable reset",
            description: "Fable only",
            availableCount: 1,
            expiresAt: iso(24),
            windowIds: ["seven_day_fable"],
          },
        ],
      },
    });
    const forOpus = QuotaRoutingService.rankQuotaCandidates({
      model: "claude-opus-5-5",
      providers: [fableOnly],
      sources: [],
      settings: {
        providerInstances: {
          [fableOnly.instanceId]: { driver: claudeDriver, enabled: true },
        },
        projectSettingsOverrides: {},
      },
      orchestrationCapableInstanceIds: new Set([fableOnly.instanceId]),
      cooldowns: new Map(),
      nowMs: NOW,
      projectId,
    });
    const forFable = QuotaRoutingService.rankQuotaCandidates({
      model: "claude-fable-5-2",
      providers: [fableOnly],
      sources: [],
      settings: {
        providerInstances: {
          [fableOnly.instanceId]: { driver: claudeDriver, enabled: true },
        },
        projectSettingsOverrides: {},
      },
      orchestrationCapableInstanceIds: new Set([fableOnly.instanceId]),
      cooldowns: new Map(),
      nowMs: NOW,
      projectId,
    });
    assert.equal(forOpus[0]?.tier, 3);
    assert.equal(forFable[0]?.tier, 1);
  });

  it("keeps 95% session usage in Tier 1 only when the expiring card covers the hot window, and excludes 100% exhausted windows", () => {
    const hotCoveredClaude = makeProvider({
      id: "hot_covered_claude",
      driver: claudeDriver,
      models: [opusModel],
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent: 95,
          resetsAt: iso(4),
          windowDurationMins: 300,
        },
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 20,
          resetsAt: iso(140),
          windowDurationMins: 10_080,
        },
      ],
      resetCredits: {
        availableCount: 1,
        nextExpiresAt: iso(24),
        options: [
          {
            creditId: "full-card",
            label: "Full reset",
            description: "Full",
            availableCount: 1,
            expiresAt: iso(24),
            windowIds: ["*"],
          },
        ],
      },
    });
    const hotWeeklyOnlyClaude = makeProvider({
      id: "hot_weekly_only_claude",
      driver: claudeDriver,
      models: [opusModel],
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent: 95,
          resetsAt: iso(4),
          windowDurationMins: 300,
        },
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 20,
          resetsAt: iso(140),
          windowDurationMins: 10_080,
        },
      ],
      resetCredits: {
        availableCount: 1,
        nextExpiresAt: iso(24),
        options: [
          {
            creditId: "weekly-card",
            label: "Weekly reset",
            description: "Weekly only",
            availableCount: 1,
            expiresAt: iso(24),
            windowIds: ["seven_day"],
          },
        ],
      },
    });
    const exhaustedWithCard = makeProvider({
      id: "exhausted_with_card",
      driver: claudeDriver,
      models: [opusModel],
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent: 100,
          resetsAt: iso(4),
          windowDurationMins: 300,
        },
      ],
      resetCredits: {
        availableCount: 1,
        nextExpiresAt: iso(24),
        options: [
          {
            creditId: "full-card",
            label: "Full reset",
            description: "Full",
            availableCount: 1,
            expiresAt: iso(24),
            windowIds: ["*"],
          },
        ],
      },
    });
    const hotUnscopedCodex = makeProvider({
      id: "hot_unscoped_codex",
      driver: codexDriver,
      models: [{ slug: "gpt-6.2-sol", name: "GPT-6.2 Sol", isCustom: false, capabilities: null }],
      windows: [
        {
          id: "primary",
          kind: "session",
          label: "Session",
          usedPercent: 95,
          resetsAt: iso(4),
          windowDurationMins: 300,
        },
        {
          id: "secondary",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 20,
          resetsAt: iso(140),
          windowDurationMins: 10_080,
        },
      ],
      resetCredits: { availableCount: 1, nextExpiresAt: iso(24) },
    });

    const claudeRanked = QuotaRoutingService.rankQuotaCandidates({
      model: "claude-opus-5-5",
      providers: [exhaustedWithCard, hotWeeklyOnlyClaude, hotCoveredClaude],
      sources: [],
      settings: {
        providerInstances: {
          [hotCoveredClaude.instanceId]: { driver: claudeDriver, enabled: true },
          [hotWeeklyOnlyClaude.instanceId]: { driver: claudeDriver, enabled: true },
          [exhaustedWithCard.instanceId]: { driver: claudeDriver, enabled: true },
        },
        projectSettingsOverrides: {},
      },
      orchestrationCapableInstanceIds: new Set([
        hotCoveredClaude.instanceId,
        hotWeeklyOnlyClaude.instanceId,
        exhaustedWithCard.instanceId,
      ]),
      cooldowns: new Map(),
      nowMs: NOW,
      projectId,
    });
    assert.deepEqual(
      claudeRanked.map((entry) => [entry.provider.instanceId, entry.tier]),
      [
        ["hot_covered_claude", 1],
        ["hot_weekly_only_claude", 3],
      ],
    );

    const codexRanked = QuotaRoutingService.rankQuotaCandidates({
      model: "gpt-6.2-sol",
      providers: [hotUnscopedCodex],
      sources: [],
      settings: {
        providerInstances: {
          [hotUnscopedCodex.instanceId]: { driver: codexDriver, enabled: true },
        },
        projectSettingsOverrides: {},
      },
      orchestrationCapableInstanceIds: new Set([hotUnscopedCodex.instanceId]),
      cooldowns: new Map(),
      nowMs: NOW,
      projectId,
    });
    assert.deepEqual(
      codexRanked.map((entry) => [entry.provider.instanceId, entry.tier]),
      [["hot_unscoped_codex", 1]],
    );
  });

  it("infers balance_relay for api-key Antigravity instances and excludes empty complete CPA pools", () => {
    const agyApiKey = makeProvider({
      id: "agy_api",
      driver: agyDriver,
      models: [geminiModel],
    });
    const agySub = makeProvider({
      id: "agy_sub",
      driver: agyDriver,
      models: [geminiModel],
    });
    assert.equal(
      QuotaRoutingService.resolveProviderBillingKind(
        { driver: agyDriver, config: { authMethod: "gemini-api-key" } },
        agyDriver,
      ),
      "balance_relay",
    );
    const ranked = QuotaRoutingService.rankQuotaCandidates({
      model: "gemini-4-neon",
      providers: [agyApiKey, agySub],
      sources: [],
      settings: {
        providerInstances: {
          [agyApiKey.instanceId]: {
            driver: agyDriver,
            enabled: true,
            config: { authMethod: "gemini-api-key" },
          },
          [agySub.instanceId]: { driver: agyDriver, enabled: true },
        },
        projectSettingsOverrides: {},
      },
      orchestrationCapableInstanceIds: new Set([agyApiKey.instanceId, agySub.instanceId]),
      cooldowns: new Map(),
      nowMs: NOW,
      projectId,
    });
    assert.deepEqual(
      ranked.map((r) => [r.provider.instanceId, r.tier]),
      [
        ["agy_sub", 3],
        ["agy_api", 4],
      ],
    );

    const cpaId = UsageLimitSourceId.make("cpa-claude");
    const cpaProvider = makeProvider({
      id: "phi_cpa_claude",
      driver: claudeDriver,
      models: [opusModel],
      quotaMode: "linked_source",
      linkedUsageSourceId: cpaId,
      endpoint: "https://cpa.test",
    });
    const emptySnapshot: UsageLimitSourceSnapshot = {
      id: cpaId,
      kind: "cliproxy",
      label: "CPA",
      endpoint: "https://cpa.test",
      checkedAt: iso(0),
      accounts: [
        {
          id: "codex-1.json",
          driver: codexDriver,
          models: ["gpt-6.2-sol"],
          usageLimits: { checkedAt: iso(0), windows: [] },
        },
      ],
    };
    const cpaRanked = QuotaRoutingService.rankQuotaCandidates({
      model: "claude-opus-5-5",
      providers: [cpaProvider],
      sources: [emptySnapshot],
      settings: { providerInstances: {}, projectSettingsOverrides: {} },
      orchestrationCapableInstanceIds: new Set([cpaProvider.instanceId]),
      cooldowns: new Map(),
      nowMs: NOW,
      projectId,
    });
    assert.deepEqual(cpaRanked, []);
  });

  it("translates effort options across drivers cleanly", () => {
    assert.deepEqual(
      QuotaRoutingService.translateModelOptionsForTarget({
        sourceOptions: [
          { id: "effort", value: "xhigh" },
          { id: "ultracode", value: true },
        ],
        targetDescriptors: agyOpusModel.capabilities?.optionDescriptors ?? [],
      }),
      [{ id: "thought_level", value: "high" }],
    );
  });
});

describe("QuotaRoutingService cooldowns and account identity", () => {
  it.effect(
    "scopes Antigravity 3p cooldowns without blocking Gemini, shares cooldowns across matching emails, and clears on fresh probe or reset",
    () =>
      Effect.gen(function* () {
        let providers: ReadonlyArray<ServerProvider> = [
          makeProvider({
            id: "a_pro",
            driver: agyDriver,
            models: [agyOpusModel, geminiModel],
            email: "dev@example.com",
            windows: [
              { id: "3p-5h", kind: "session", label: "3P", usedPercent: 100, resetsAt: iso(5) },
              {
                id: "gemini-5h",
                kind: "session",
                label: "Gemini",
                usedPercent: 10,
                resetsAt: iso(5),
              },
            ],
            checkedAtOffsetHours: 0,
          }),
          makeProvider({
            id: "a_pro_overlay",
            driver: agyDriver,
            models: [agyOpusModel, geminiModel],
            email: "DEV@example.com",
            windows: [
              { id: "3p-5h", kind: "session", label: "3P", usedPercent: 10, resetsAt: iso(5) },
              {
                id: "gemini-5h",
                kind: "session",
                label: "Gemini",
                usedPercent: 10,
                resetsAt: iso(5),
              },
            ],
            checkedAtOffsetHours: 0,
          }),
          makeProvider({
            id: "a_ultra",
            driver: agyDriver,
            models: [agyOpusModel, geminiModel],
            email: "ultra@example.com",
            windows: [
              { id: "3p-5h", kind: "session", label: "3P", usedPercent: 20, resetsAt: iso(5) },
              {
                id: "gemini-5h",
                kind: "session",
                label: "Gemini",
                usedPercent: 10,
                resetsAt: iso(5),
              },
            ],
            checkedAtOffsetHours: 0,
          }),
        ];

        const layer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.sync(() => providers),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({
                current: Effect.succeed([]),
              }),
              ServerSettings.layerTest({
                providerInstances: {
                  [ProviderInstanceId.make("a_pro")]: { driver: agyDriver, enabled: true },
                  [ProviderInstanceId.make("a_pro_overlay")]: { driver: agyDriver, enabled: true },
                  [ProviderInstanceId.make("a_ultra")]: { driver: agyDriver, enabled: true },
                },
              }),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed(providers.map((p) => p.instanceId)),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          yield* router.recordFailure({
            instanceId: ProviderInstanceId.make("a_pro"),
            model: "claude-opus-5-5",
            failedAtMs: NOW,
          });
          // Both a_pro and its same-email overlay are cooled down for 3p models -> selects a_ultra.
          const picked = yield* router.selectForModel({
            model: "claude-opus-5-5",
            projectId,
            nowMs: NOW + 60_000,
          });
          assert.isTrue(Option.isSome(picked));
          if (Option.isSome(picked)) {
            assert.equal(picked.value.modelSelection.instanceId, "a_ultra");
          }
          // Gemini scope on a_pro stays healthy!
          assert.isTrue(
            yield* router.isInstanceHealthyForModel({
              instanceId: ProviderInstanceId.make("a_pro"),
              model: "gemini-4-neon",
              projectId,
              nowMs: NOW + 60_000,
            }),
          );
          // A fresher probe reporting < 100% clears cooldown automatically during selection.
          providers = [
            makeProvider({
              id: "a_pro",
              driver: agyDriver,
              models: [agyOpusModel, geminiModel],
              email: "dev@example.com",
              windows: [
                { id: "3p-5h", kind: "session", label: "3P", usedPercent: 5, resetsAt: iso(5) },
                {
                  id: "gemini-5h",
                  kind: "session",
                  label: "Gemini",
                  usedPercent: 10,
                  resetsAt: iso(5),
                },
              ],
              checkedAtOffsetHours: 0.05,
            }),
            providers[1]!,
            providers[2]!,
          ];
          assert.isTrue(
            yield* router.isInstanceHealthyForModel({
              instanceId: ProviderInstanceId.make("a_pro"),
              model: "claude-opus-5-5",
              projectId,
              nowMs: NOW + 4 * 60_000,
            }),
          );
          yield* router.clearCooldown({ instanceId: ProviderInstanceId.make("a_pro") });
          assert.deepEqual(
            (yield* router.getCooldownStatus(ProviderInstanceId.make("a_pro"), NOW + 60_000))
              .scopedCooldowns,
            [],
          );
        }).pipe(Effect.provide(layer));
      }),
  );
});
