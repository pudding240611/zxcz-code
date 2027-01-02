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
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { runMigrations } from "../persistence/Migrations.ts";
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
  readonly profileId?: string;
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
      ...(input.profileId === undefined ? {} : { profileId: input.profileId }),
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
        { config: { authMethod: "gemini-api-key" } },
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

  it("enforces strict review invariant in resolveOrchestrationModelChain", () => {
    const primary = { instanceId: ProviderInstanceId.make("p1"), model: "claude-opus-5-5" };
    const primaryFb = { instanceId: ProviderInstanceId.make("p2"), model: "gemini-4-neon" };
    const generalPrimary = { instanceId: ProviderInstanceId.make("g1"), model: "gpt-6.2-sol" };
    const generalFb = { instanceId: ProviderInstanceId.make("g2"), model: "claude-sonnet-4-6" };
    const reviewPrimary = { instanceId: ProviderInstanceId.make("r1"), model: "gpt-6.2-sol" };
    const reviewFb = { instanceId: ProviderInstanceId.make("r2"), model: "claude-opus-5-5" };

    assert.deepEqual(
      QuotaRoutingService.resolveOrchestrationModelChain(
        {
          primaryOrchestrator: primary,
          primaryOrchestratorFallbacks: [primaryFb],
          roleBindings: { general: { primary: generalPrimary, fallbacks: [generalFb] } },
        },
        "primary",
      ),
      [primary, primaryFb],
    );
    // Strict review invariant: unbound review gets only general.primary, never general.fallbacks or primary fallbacks.
    assert.deepEqual(
      QuotaRoutingService.resolveOrchestrationModelChain(
        {
          primaryOrchestrator: primary,
          primaryOrchestratorFallbacks: [primaryFb],
          roleBindings: { general: { primary: generalPrimary, fallbacks: [generalFb] } },
        },
        "review",
      ),
      [generalPrimary],
    );
    // Bound review gets its own primary + fallbacks.
    assert.deepEqual(
      QuotaRoutingService.resolveOrchestrationModelChain(
        {
          primaryOrchestrator: primary,
          primaryOrchestratorFallbacks: [primaryFb],
          roleBindings: {
            general: { primary: generalPrimary, fallbacks: [generalFb] },
            review: { primary: reviewPrimary, fallbacks: [reviewFb] },
          },
        },
        "review",
      ),
      [reviewPrimary, reviewFb],
    );
    // Non-review unbound roles inherit general primary + fallbacks.
    assert.deepEqual(
      QuotaRoutingService.resolveOrchestrationModelChain(
        {
          primaryOrchestrator: primary,
          primaryOrchestratorFallbacks: [primaryFb],
          roleBindings: { general: { primary: generalPrimary, fallbacks: [generalFb] } },
        },
        "test",
      ),
      [generalPrimary, generalFb],
    );
  });

  it("enforces strict review invariant in resolveDefaultLaunchModelChain", () => {
    const defaultSelection = { instanceId: ProviderInstanceId.make("d1"), model: "gpt-5.4" };
    const primaryFb = { instanceId: ProviderInstanceId.make("p2"), model: "gpt-5.4-mini" };
    const generalPrimary = { instanceId: ProviderInstanceId.make("g1"), model: "gpt-6.2-sol" };
    const generalFb = { instanceId: ProviderInstanceId.make("g2"), model: "gpt-5.4-mini" };

    assert.deepEqual(
      QuotaRoutingService.resolveDefaultLaunchModelChain({
        orchestration: {
          primaryOrchestrator: defaultSelection,
          primaryOrchestratorFallbacks: [primaryFb],
          roleBindings: { general: { primary: generalPrimary, fallbacks: [generalFb] } },
        },
        defaultSelection,
        taskRole: "review",
      }),
      {
        chain: [generalPrimary],
        exhaustedFallbackSelection: generalPrimary,
      },
    );
    assert.deepEqual(
      QuotaRoutingService.resolveDefaultLaunchModelChain({
        orchestration: {
          primaryOrchestrator: defaultSelection,
          primaryOrchestratorFallbacks: [primaryFb],
          roleBindings: {},
        },
        defaultSelection,
        taskRole: "review",
      }),
      {
        chain: [defaultSelection],
        exhaustedFallbackSelection: defaultSelection,
      },
    );
    assert.deepEqual(
      QuotaRoutingService.resolveDefaultLaunchModelChain({
        orchestration: {
          primaryOrchestrator: defaultSelection,
          primaryOrchestratorFallbacks: [primaryFb],
          roleBindings: { general: { primary: generalPrimary, fallbacks: [generalFb] } },
        },
        defaultSelection,
        taskRole: "test",
      }),
      {
        chain: [generalPrimary, generalFb],
        exhaustedFallbackSelection: generalPrimary,
      },
    );
    assert.deepEqual(
      QuotaRoutingService.resolveDefaultLaunchModelChain({
        orchestration: {
          primaryOrchestrator: defaultSelection,
          primaryOrchestratorFallbacks: [primaryFb],
          roleBindings: { general: { primary: generalPrimary, fallbacks: [generalFb] } },
        },
        defaultSelection,
      }),
      {
        chain: [defaultSelection, primaryFb],
        exhaustedFallbackSelection: defaultSelection,
      },
    );
    const reviewPrimary = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-review" };
    const extra1 = { instanceId: ProviderInstanceId.make("codex"), model: "extra-1" };
    const extra2 = { instanceId: ProviderInstanceId.make("codex"), model: "extra-2" };
    const extra3 = { instanceId: ProviderInstanceId.make("codex"), model: "extra-3" };
    const extra4 = { instanceId: ProviderInstanceId.make("codex"), model: "extra-4" };
    assert.deepEqual(
      QuotaRoutingService.resolveOrchestrationModelChain(
        {
          primaryOrchestrator: defaultSelection,
          primaryOrchestratorFallbacks: [extra1, extra2, extra3, extra4],
          roleBindings: {
            review: { primary: reviewPrimary, fallbacks: [extra1, extra2, extra3, extra4] },
          },
        },
        "primary",
      ),
      [defaultSelection, extra1, extra2, extra3],
    );
    assert.deepEqual(
      QuotaRoutingService.resolveOrchestrationModelChain(
        {
          primaryOrchestrator: defaultSelection,
          roleBindings: {
            review: { primary: reviewPrimary, fallbacks: [extra1, extra2, extra3, extra4] },
          },
        },
        "review",
      ),
      [reviewPrimary, extra1, extra2, extra3],
    );
  });

  it("applies intra-tier routingPriority while keeping Tier 1-3 strictly ahead of Tier 4", () => {
    const subLow = makeProvider({ id: "sub_low", driver: claudeDriver, models: [opusModel] });
    const relayA = makeProvider({ id: "relay_a", driver: claudeDriver, models: [opusModel] });
    const relayB = makeProvider({ id: "relay_b", driver: claudeDriver, models: [opusModel] });
    const ranked = QuotaRoutingService.rankQuotaCandidates({
      model: "claude-opus-5-5",
      providers: [relayA, relayB, subLow],
      sources: [],
      settings: {
        providerInstances: {
          [subLow.instanceId]: { driver: claudeDriver, enabled: true, routingPriority: -100 },
          [relayA.instanceId]: {
            driver: claudeDriver,
            enabled: true,
            billingKind: "balance_relay",
            routingPriority: 10,
          },
          [relayB.instanceId]: {
            driver: claudeDriver,
            enabled: true,
            billingKind: "balance_relay",
            routingPriority: 100,
          },
        },
        projectSettingsOverrides: {},
      },
      orchestrationCapableInstanceIds: new Set([
        subLow.instanceId,
        relayA.instanceId,
        relayB.instanceId,
      ]),
      cooldowns: new Map(),
      nowMs: NOW,
      projectId,
    });
    assert.deepEqual(
      ranked.map((r) => [r.provider.instanceId, r.tier, r.routingPriority]),
      [
        ["sub_low", 3, -100],
        ["relay_b", 4, 100],
        ["relay_a", 4, 10],
      ],
    );
  });

  it.effect(
    "matches HTTP relay quotaAccounts before quotaMode off short-circuit, enforces lowBalanceThresholdUsd, treats stale errors as unknown, and clears cooldown on fresh positive balance",
    () =>
      Effect.gen(function* () {
        const relayId = ProviderInstanceId.make("relay_http");
        const sourceId = UsageLimitSourceId.make("relay_billing");
        const relayProvider = makeProvider({
          id: "relay_http",
          driver: codexDriver,
          quotaMode: "off",
          models: [{ slug: "gpt-6.2-sol", name: "Sol", isCustom: false, capabilities: null }],
        });
        let sources: ReadonlyArray<UsageLimitSourceSnapshot> = [];
        const settings = {
          providerInstances: {
            [relayId]: {
              driver: codexDriver,
              enabled: true,
              quotaMode: "off",
              billingKind: "balance_relay" as const,
            },
          },
          projectSettingsOverrides: {},
          usageLimitSources: {
            [sourceId]: {
              kind: "http" as const,
              httpProtocol: "openai_billing" as const,
              targetInstanceId: relayId,
              lowBalanceThresholdUsd: 5,
              url: "https://relay.example.test",
              managementKey: "sk-test",
              enabled: true,
            },
          },
        };
        const layer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([relayProvider]),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({
                current: Effect.sync(() => sources),
              }),
              ServerSettings.layerTest(settings),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([relayId]),
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          // Below lowBalanceThresholdUsd (3 <= 5) -> exhausted.
          sources = [
            {
              id: sourceId,
              kind: "http",
              label: "Relay Billing",
              checkedAt: iso(0),
              accounts: [],
              quotaAccounts: [
                {
                  id: sourceId,
                  label: "Relay Billing",
                  providerInstanceId: relayId,
                  remainingBalanceUsd: 3,
                  totalBalanceUsd: 100,
                  windows: [{ id: "balance", kind: "other", label: "Balance", usedPercent: 97 }],
                },
              ],
            },
          ];
          assert.isFalse(
            yield* router.isInstanceHealthyForModel({
              instanceId: relayId,
              model: "gpt-6.2-sol",
              projectId,
              settings,
              nowMs: NOW,
            }),
          );
          // Stale/errored source -> unknown (stays routable conservatively rather than exhausted).
          sources = [
            {
              id: sourceId,
              kind: "http",
              label: "Relay Billing",
              checkedAt: iso(0),
              error: "timeout",
              accounts: [],
              quotaAccounts: [
                {
                  id: sourceId,
                  label: "Relay Billing",
                  providerInstanceId: relayId,
                  remainingBalanceUsd: 0,
                  totalBalanceUsd: 100,
                  windows: [{ id: "balance", kind: "other", label: "Balance", usedPercent: 100 }],
                },
              ],
            },
          ];
          assert.isTrue(
            yield* router.isInstanceHealthyForModel({
              instanceId: relayId,
              model: "gpt-6.2-sol",
              projectId,
              settings,
              nowMs: NOW,
            }),
          );
          // Record failure, then publish a fresh positive balance probe -> clears cooldown.
          yield* router.recordFailure({
            instanceId: relayId,
            model: "gpt-6.2-sol",
            failedAtMs: NOW,
            accountWide: true,
          });
          assert.isFalse(
            yield* router.isInstanceHealthyForModel({
              instanceId: relayId,
              model: "gpt-6.2-sol",
              projectId,
              settings,
              nowMs: NOW + 30_000,
            }),
          );
          sources = [
            {
              id: sourceId,
              kind: "http",
              label: "Relay Billing",
              checkedAt: iso(0.05),
              accounts: [],
              quotaAccounts: [
                {
                  id: sourceId,
                  label: "Relay Billing",
                  providerInstanceId: relayId,
                  remainingBalanceUsd: 50,
                  totalBalanceUsd: 100,
                  windows: [{ id: "balance", kind: "other", label: "Balance", usedPercent: 50 }],
                },
              ],
            },
          ];
          assert.isTrue(
            yield* router.isInstanceHealthyForModel({
              instanceId: relayId,
              model: "gpt-6.2-sol",
              projectId,
              settings,
              nowMs: NOW + 4 * 60_000,
            }),
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "selectForChain keeps unprobed empty-catalog subscription ahead of Tier 4 relay and skips candidates failing validation",
    () =>
      Effect.gen(function* () {
        const unprobedId = ProviderInstanceId.make("sub_unprobed");
        const relayId = ProviderInstanceId.make("relay_opus");
        const fbId = ProviderInstanceId.make("sub_fb");
        const providers: ReadonlyArray<ServerProvider> = [
          makeProvider({ id: "sub_unprobed", driver: claudeDriver, models: [] }),
          makeProvider({ id: "relay_opus", driver: claudeDriver, models: [opusModel] }),
          makeProvider({ id: "sub_fb", driver: agyDriver, models: [geminiModel] }),
        ];
        const settings = {
          providerInstances: {
            [unprobedId]: { driver: claudeDriver, enabled: true },
            [relayId]: {
              driver: claudeDriver,
              enabled: true,
              billingKind: "balance_relay" as const,
            },
            [fbId]: { driver: agyDriver, enabled: true },
          },
          projectSettingsOverrides: {},
        };
        const layer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(providers),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({
                current: Effect.succeed([]),
              }),
              ServerSettings.layerTest(settings),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([unprobedId, relayId, fbId]),
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          const direct = yield* router.selectForChain({
            chain: [
              { instanceId: unprobedId, model: "claude-opus-5-5" },
              { instanceId: fbId, model: "gemini-4-neon" },
            ],
            projectId,
            allowBalanceRelay: true,
            nowMs: NOW,
          });
          assert.isTrue(Option.isSome(direct));
          if (Option.isSome(direct)) {
            assert.equal(direct.value.modelSelection.instanceId, unprobedId);
          }

          const fallbackAfterReject = yield* router.selectForChain({
            chain: [
              { instanceId: unprobedId, model: "claude-opus-5-5" },
              { instanceId: fbId, model: "gemini-4-neon" },
            ],
            projectId,
            allowBalanceRelay: true,
            nowMs: NOW,
            validateCandidate: (candidate) =>
              Effect.succeed(
                candidate.instanceId !== unprobedId && candidate.instanceId !== relayId,
              ),
          });
          assert.isTrue(Option.isSome(fallbackAfterReject));
          if (Option.isSome(fallbackAfterReject)) {
            assert.equal(fallbackAfterReject.value.modelSelection.instanceId, fbId);
            assert.equal(fallbackAfterReject.value.modelSelection.model, "gemini-4-neon");
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "spreads concurrent sibling subagents across healthy same-model accounts and avoids draining a heavily used preferred account (#423)",
    () =>
      Effect.gen(function* () {
        const makeCodex = (id: string, used5h: number, used7d: number) =>
          makeProvider({
            id,
            driver: codexDriver,
            models: [{ slug: "gpt-6.2-sol", name: "Sol", isCustom: false, capabilities: null }],
            windows: [
              {
                id: "primary",
                kind: "session",
                label: "5h",
                usedPercent: used5h,
                resetsAt: iso(5),
                windowDurationMins: 300,
              },
              {
                id: "weekly",
                kind: "weekly",
                label: "7d",
                usedPercent: used7d,
                resetsAt: iso(168),
                windowDurationMins: 10_080,
              },
            ],
          });

        const c1 = makeCodex("codex", 0, 0);
        const c2 = makeCodex("codex-2", 0, 0);
        const c3 = makeCodex("codex-3", 0, 0);
        const c4 = makeCodex("codex-4", 0, 0);
        let providers = [c1, c2, c3, c4];
        const settings = {
          providerInstances: {
            [c1.instanceId]: { driver: codexDriver, enabled: true },
            [c2.instanceId]: { driver: codexDriver, enabled: true },
            [c3.instanceId]: { driver: codexDriver, enabled: true },
            [c4.instanceId]: { driver: codexDriver, enabled: true },
          },
          projectSettingsOverrides: {},
        };
        const layer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.sync(() => providers),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({
                current: Effect.succeed([]),
              }),
              ServerSettings.layerTest(settings),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () =>
                  Effect.succeed([c1.instanceId, c2.instanceId, c3.instanceId, c4.instanceId]),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          const picks: Array<string> = [];
          for (let i = 0; i < 4; i++) {
            const pick = yield* router.selectForModel({
              model: "gpt-6.2-sol",
              sourceDriver: codexDriver,
              preferredInstanceId: c1.instanceId,
              balanceScopeKey: "parent-thread-1",
              softAvoidInstanceId: c1.instanceId,
              projectId,
              nowMs: NOW + i * 1_000,
            });
            assert.isTrue(Option.isSome(pick));
            if (Option.isSome(pick)) {
              picks.push(pick.value.modelSelection.instanceId);
            }
          }
          // Subagents spread away from parent's codex first, covering all 4 accounts without piling onto one.
          assert.deepEqual(picks, ["codex-2", "codex-3", "codex-4", "codex"]);

          // When preferred codex is heavily used (65%) and codex-3 is fresh (0%), pick codex-3.
          providers = [
            makeCodex("codex", 65, 50),
            makeCodex("codex-2", 40, 40),
            makeCodex("codex-3", 0, 0),
            makeCodex("codex-4", 30, 30),
          ];
          const headroomPick = yield* router.selectForModel({
            model: "gpt-6.2-sol",
            sourceDriver: codexDriver,
            preferredInstanceId: c1.instanceId,
            projectId,
            nowMs: NOW + 10 * 60_000,
          });
          assert.isTrue(Option.isSome(headroomPick));
          if (Option.isSome(headroomPick)) {
            assert.equal(headroomPick.value.modelSelection.instanceId, "codex-3");
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "serializes concurrent parallel selectForModel and selectForChain bursts across same-model accounts",
    () =>
      Effect.gen(function* () {
        const makeCodex = (id: string) =>
          makeProvider({
            id,
            driver: codexDriver,
            models: [{ slug: "gpt-6.2-sol", name: "Sol", isCustom: false, capabilities: null }],
            windows: [
              {
                id: "primary",
                kind: "session",
                label: "5h",
                usedPercent: 10,
                resetsAt: iso(5),
                windowDurationMins: 300,
              },
            ],
          });

        const c1 = makeCodex("codex");
        const c2 = makeCodex("codex-2");
        const c3 = makeCodex("codex-3");
        const providers = [c1, c2, c3];
        const settings = {
          providerInstances: {
            [c1.instanceId]: { driver: codexDriver, enabled: true },
            [c2.instanceId]: { driver: codexDriver, enabled: true },
            [c3.instanceId]: { driver: codexDriver, enabled: true },
          },
          projectSettingsOverrides: {},
        };
        const layer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.yieldNow.pipe(Effect.as(providers)),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({
                current: Effect.succeed([]),
              }),
              ServerSettings.layerTest(settings),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([c1.instanceId, c2.instanceId, c3.instanceId]),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          const modelPicks = yield* Effect.forEach(
            [0, 1, 2],
            () =>
              router.selectForModel({
                model: "gpt-6.2-sol",
                sourceDriver: codexDriver,
                preferredInstanceId: c1.instanceId,
                balanceScopeKey: "parallel-model-scope",
                projectId,
                nowMs: NOW,
              }),
            { concurrency: "unbounded" },
          );
          const modelIds = modelPicks.flatMap((opt) =>
            Option.isSome(opt) ? [opt.value.modelSelection.instanceId] : [],
          );
          assert.equal(new Set(modelIds).size, 3);

          const chainPicks = yield* Effect.forEach(
            [0, 1, 2],
            () =>
              router.selectForChain({
                chain: [{ instanceId: c1.instanceId, model: "gpt-6.2-sol" }],
                balanceScopeKey: "parallel-chain-scope",
                projectId,
                nowMs: NOW + 1_000,
                validateCandidate: () => Effect.yieldNow.pipe(Effect.as(true)),
              }),
            { concurrency: "unbounded" },
          );
          const chainIds = chainPicks.flatMap((opt) =>
            Option.isSome(opt) ? [opt.value.modelSelection.instanceId] : [],
          );
          assert.equal(new Set(chainIds).size, 3);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "escalates consecutive 429 cooldowns, resets after recovery or fresh probe, and keeps antigravity gemini/3p status isolated",
    () =>
      Effect.gen(function* () {
        const agyId = ProviderInstanceId.make("a_pro");
        const agyOpusModel = {
          slug: "claude-opus-5-5",
          name: "Opus",
          isCustom: false,
          capabilities: null,
        };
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
                usedPercent: 100,
                resetsAt: iso(5),
              },
            ],
            checkedAtOffsetHours: -0.1,
          }),
        ];
        const settings = {
          providerInstances: {
            [agyId]: { driver: agyDriver, enabled: true },
          },
          projectSettingsOverrides: {},
        };
        const layer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.sync(() => providers),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({
                current: Effect.succeed([]),
              }),
              ServerSettings.layerTest(settings),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([agyId]),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;

          // 1st failure on 3p -> 5m cooldown; 2nd rapid failure -> 15m; 3rd -> 60m.
          yield* router.recordFailure({
            instanceId: agyId,
            model: "claude-opus-5-5",
            failedAtMs: NOW,
          });
          const status1 = yield* router.getCooldownStatus(agyId, NOW + 1_000);
          assert.equal(status1.scopedCooldowns.length, 1);
          assert.equal(status1.scopedCooldowns[0]!.scope, "3p");
          assert.equal(Date.parse(status1.scopedCooldowns[0]!.until), NOW + 5 * 60_000);

          yield* router.recordFailure({
            instanceId: agyId,
            model: "claude-opus-5-5",
            failedAtMs: NOW + 5 * 60_000 + 1_000,
          });
          const status2 = yield* router.getCooldownStatus(agyId, NOW + 5 * 60_000 + 2_000);
          assert.equal(
            Date.parse(status2.scopedCooldowns[0]!.until),
            NOW + 5 * 60_000 + 1_000 + 15 * 60_000,
          );

          yield* router.recordFailure({
            instanceId: agyId,
            model: "claude-opus-5-5",
            failedAtMs: NOW + 21 * 60_000,
          });
          const status3 = yield* router.getCooldownStatus(agyId, NOW + 21 * 60_000 + 1_000);
          assert.equal(
            Date.parse(status3.scopedCooldowns[0]!.until),
            NOW + 21 * 60_000 + 60 * 60_000,
          );

          // Record a separate Gemini failure as well.
          yield* router.recordFailure({
            instanceId: agyId,
            model: "gemini-4-neon",
            failedAtMs: NOW + 22 * 60_000,
          });
          const bothCooling = yield* router.getCooldownStatus(agyId, NOW + 22 * 60_000 + 1_000);
          assert.deepEqual(
            bothCooling.scopedCooldowns.map((entry) => entry.scope),
            ["3p", "gemini"],
          );

          // Fresh probe shows Gemini recovered (15% used) while 3p is still 100% exhausted.
          providers = [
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
                  usedPercent: 15,
                  resetsAt: iso(5),
                },
              ],
              checkedAtOffsetHours: 23 / 60,
            }),
          ];
          const partialRecovered = yield* router.getCooldownStatus(agyId, NOW + 24 * 60_000);
          assert.deepEqual(
            partialRecovered.scopedCooldowns.map((entry) => entry.scope),
            ["3p"],
          );

          // Fresh probe now shows 3p also recovered -> getCooldownStatus clears 3p and a later failure resets back to 5m (not 60m).
          providers = [
            makeProvider({
              id: "a_pro",
              driver: agyDriver,
              models: [agyOpusModel, geminiModel],
              email: "dev@example.com",
              windows: [
                { id: "3p-5h", kind: "session", label: "3P", usedPercent: 20, resetsAt: iso(5) },
                {
                  id: "gemini-5h",
                  kind: "session",
                  label: "Gemini",
                  usedPercent: 15,
                  resetsAt: iso(5),
                },
              ],
              checkedAtOffsetHours: 25 / 60,
            }),
          ];
          const fullyRecovered = yield* router.getCooldownStatus(agyId, NOW + 26 * 60_000);
          assert.deepEqual(fullyRecovered.scopedCooldowns, []);

          // Failure after probe-confirmed recovery restarts at 5m backoff instead of keeping the stale 60m deadline.
          const afterRecoveryFailMs = NOW + 27 * 60_000;
          yield* router.recordFailure({
            instanceId: agyId,
            model: "claude-opus-5-5",
            failedAtMs: afterRecoveryFailMs,
          });
          const resetBackoffStatus = yield* router.getCooldownStatus(
            agyId,
            afterRecoveryFailMs + 1_000,
          );
          assert.equal(resetBackoffStatus.scopedCooldowns.length, 1);
          assert.equal(
            Date.parse(resetBackoffStatus.scopedCooldowns[0]!.until),
            afterRecoveryFailMs + 5 * 60_000,
          );

          // Failure after >30m quiet period post-cooldown expiry also resets backoff back to 5m.
          const muchLaterMs = afterRecoveryFailMs + 5 * 60_000 + 31 * 60_000;
          yield* router.recordFailure({
            instanceId: agyId,
            model: "claude-opus-5-5",
            failedAtMs: muchLaterMs,
          });
          const quietResetStatus = yield* router.getCooldownStatus(agyId, muchLaterMs + 1_000);
          assert.equal(
            Date.parse(quietResetStatus.scopedCooldowns[0]!.until),
            muchLaterMs + 5 * 60_000,
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "deduplicates fallback instance identity cooldowns, re-checks cooldowns after async validation, and enforces model-specific and single-source relay recovery",
    () =>
      Effect.gen(function* () {
        const c1 = makeProvider({
          id: "codex_bare",
          driver: codexDriver,
          models: [{ slug: "gpt-6.2-sol", name: "Sol", isCustom: false, capabilities: null }],
        });
        const c2 = makeProvider({
          id: "codex_backup",
          driver: codexDriver,
          models: [{ slug: "gpt-6.2-sol", name: "Sol", isCustom: false, capabilities: null }],
        });
        const claudeId = ProviderInstanceId.make("claude_sub");
        const relayId = ProviderInstanceId.make("relay_dual");
        const relaySourceOld = UsageLimitSourceId.make("relay-old");
        const relaySourceNew = UsageLimitSourceId.make("relay-new");

        const providers: ReadonlyArray<ServerProvider> = [
          c1,
          c2,
          makeProvider({
            id: "claude_sub",
            driver: claudeDriver,
            models: [opusModel],
            windows: [
              { id: "five_hour", kind: "session", label: "5h", usedPercent: 20, resetsAt: iso(5) },
              {
                id: "seven_day_opus",
                kind: "weekly",
                label: "Opus 7d",
                usedPercent: 100,
                resetsAt: iso(24),
                modelIds: ["claude-opus-5-5"],
              },
            ],
            checkedAtOffsetHours: 0.05,
          }),
          makeProvider({
            id: "relay_dual",
            driver: codexDriver,
            models: [{ slug: "gpt-6.2-sol", name: "Sol", isCustom: false, capabilities: null }],
          }),
        ];

        const sources: ReadonlyArray<UsageLimitSourceSnapshot> = [
          {
            id: relaySourceOld,
            kind: "http",
            label: "Old Healthy",
            checkedAt: iso(-0.05),
            accounts: [],
            quotaAccounts: [
              {
                id: relaySourceOld,
                label: "Old Healthy",
                providerInstanceId: relayId,
                remainingBalanceUsd: 50,
                totalBalanceUsd: 100,
                windows: [{ id: "balance", kind: "other", label: "Balance", usedPercent: 50 }],
              },
            ],
          },
          {
            id: relaySourceNew,
            kind: "http",
            label: "New Exhausted",
            checkedAt: iso(0.05),
            accounts: [],
            quotaAccounts: [
              {
                id: relaySourceNew,
                label: "New Exhausted",
                providerInstanceId: relayId,
                remainingBalanceUsd: 0,
                totalBalanceUsd: 100,
                windows: [{ id: "balance", kind: "other", label: "Balance", usedPercent: 100 }],
              },
            ],
          },
        ];

        const settings = {
          providerInstances: {
            [c1.instanceId]: { driver: codexDriver, enabled: true },
            [c2.instanceId]: { driver: codexDriver, enabled: true },
            [claudeId]: { driver: claudeDriver, enabled: true },
            [relayId]: {
              driver: codexDriver,
              enabled: true,
              billingKind: "balance_relay" as const,
            },
          },
          projectSettingsOverrides: {},
        };
        const layer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(providers),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({
                current: Effect.succeed(sources),
              }),
              ServerSettings.layerTest(settings),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([c1.instanceId, c2.instanceId, claudeId, relayId]),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;

          // 1. Single 429 on bare instance:<id> identity stays at 5m (not double-incremented to 15m).
          yield* router.recordFailure({
            instanceId: c2.instanceId,
            model: "gpt-6.2-sol",
            failedAtMs: NOW,
          });
          const bareStatus = yield* router.getCooldownStatus(c2.instanceId, NOW + 1_000);
          assert.equal(bareStatus.scopedCooldowns.length, 1);
          assert.equal(Date.parse(bareStatus.scopedCooldowns[0]!.until), NOW + 5 * 60_000);
          yield* router.clearCooldown({ instanceId: c2.instanceId });

          // 2. If recordFailure hits while validateCandidate is suspended, selectForChain re-checks and picks c2 instead of c1.
          let injectedFailure = false;
          const chainPick = yield* router.selectForChain({
            chain: [{ instanceId: c1.instanceId, model: "gpt-6.2-sol" }],
            projectId,
            nowMs: NOW + 1_000,
            validateCandidate: (candidate) =>
              Effect.gen(function* () {
                if (!injectedFailure && candidate.instanceId === c1.instanceId) {
                  injectedFailure = true;
                  yield* router.recordFailure({
                    instanceId: c1.instanceId,
                    model: "gpt-6.2-sol",
                    failedAtMs: NOW + 1_000,
                  });
                }
                return true;
              }),
          });
          assert.isTrue(Option.isSome(chainPick));
          if (Option.isSome(chainPick)) {
            assert.equal(chainPick.value.modelSelection.instanceId, c2.instanceId);
          }

          // 3. Opus 429 stays in cooldown when five_hour is healthy (20%) but seven_day_opus is still 100%.
          yield* router.recordFailure({
            instanceId: claudeId,
            model: "claude-opus-5-5",
            failedAtMs: NOW,
          });
          const opusCooldown = yield* router.getCooldownStatus(claudeId, NOW + 4 * 60_000);
          assert.equal(opusCooldown.scopedCooldowns.length, 1);

          // 4. Two-source HTTP relay cannot stitch an older healthy source with a newer exhausted source to clear cooldown.
          yield* router.recordFailure({
            instanceId: relayId,
            model: "gpt-6.2-sol",
            failedAtMs: NOW,
            accountWide: true,
          });
          assert.isFalse(
            yield* router.isInstanceHealthyForModel({
              instanceId: relayId,
              model: "gpt-6.2-sol",
              projectId,
              settings,
              nowMs: NOW + 4 * 60_000,
            }),
          );
          const relayStatus = yield* router.getCooldownStatus(relayId, NOW + 4 * 60_000);
          assert.isNotNull(relayStatus.coolingDownUntil);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "exposes zero-PII routing observability snapshot and enforces multi-window recovery and 429 same-model backoff boundaries",
    () =>
      Effect.gen(function* () {
        const codexModel = {
          slug: "gpt-6.2-sol",
          name: "Sol",
          isCustom: false,
          capabilities: null,
        };
        const makeCodex = (
          id: string,
          email: string,
          used5h: number,
          used7d: number,
          offsetHours: number,
        ) =>
          makeProvider({
            id,
            driver: codexDriver,
            models: [codexModel],
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "5h",
                usedPercent: used5h,
                resetsAt: iso(5),
              },
              {
                id: "seven_day",
                kind: "weekly",
                label: "7d",
                usedPercent: used7d,
                resetsAt: iso(48),
              },
            ],
            checkedAtOffsetHours: offsetHours,
            email,
          });

        const baseC1 = makeCodex(
          "codex_jane_secret",
          "alice@private-corp.internal",
          20,
          100,
          -0.05,
        );
        const c1Pii: ServerProvider = {
          ...baseC1,
          displayName: "Jane Doe devbox-internal 2001:db8::dead:beef sk-secret-1234567890abcdef",
          auth: { ...baseC1.auth, endpoint: "https://10.8.0.4:8443/v1" },
        };
        const c2 = makeCodex("codex_obs_2", "bob@private-corp.internal", 15, 25, 0.05);
        const c3 = makeCodex("codex_obs_3", "carol@private-corp.internal", 15, 25, 0.05);
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([c1Pii, c2, c3]);

        // Equal priority on c2 and c3 so load balancing spreads across both healthy same-model accounts.
        const settings = {
          providerInstances: {
            [c1Pii.instanceId]: { driver: codexDriver, enabled: true, routingPriority: 1 as const },
            [c2.instanceId]: { driver: codexDriver, enabled: true, routingPriority: 2 as const },
            [c3.instanceId]: { driver: codexDriver, enabled: true, routingPriority: 2 as const },
          },
          projectSettingsOverrides: {},
        };
        const layer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Ref.get(providersRef),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
              ServerSettings.layerTest(settings),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([c1Pii.instanceId, c2.instanceId, c3.instanceId]),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;

          // 1. 429 on c1 (5m backoff) spreads 4 same-model selections evenly across c2 & c3.
          yield* router.recordFailure({
            instanceId: c1Pii.instanceId,
            model: "gpt-6.2-sol",
            failedAtMs: NOW,
          });
          const picks: Array<ProviderInstanceId> = [];
          for (let i = 0; i < 4; i += 1) {
            const pick = yield* router.selectForModel({
              model: "gpt-6.2-sol",
              projectId,
              balanceAccounts: true,
              balanceScopeKey: "secret-user-thread-scope@corp",
              nowMs: NOW + 1_000 + i * 1_000,
            });
            assert.isTrue(Option.isSome(pick));
            if (Option.isSome(pick)) picks.push(pick.value.modelSelection.instanceId);
          }
          assert.isFalse(picks.includes(c1Pii.instanceId));
          assert.equal(picks.filter((id) => id === c2.instanceId).length, 2);
          assert.equal(picks.filter((id) => id === c3.instanceId).length, 2);

          // 2. Observability snapshot emits server-generated opaque labels, closed-enum scope, and zero PII.
          const snap = yield* router.getObservabilitySnapshot(NOW + 10_000);
          assert.equal(snap.totalRecentAssignments, 4);
          const serialized = JSON.stringify(snap);
          for (const pii of [
            "alice@private-corp.internal",
            "Jane Doe",
            "devbox-internal",
            "2001:db8::dead:beef",
            "sk-secret-1234567890abcdef",
            "10.8.0.4",
            "codex_jane_secret",
            "secret-user-thread-scope",
            "account:",
          ]) {
            assert.isFalse(serialized.includes(pii), `Unexpected PII leaked: ${pii}`);
          }
          const [obs1, obs2, obs3] = snap.accounts;
          assert.equal(obs1!.accountLabel, "Codex #1");
          assert.equal(obs1!.state, "cooling_down");
          assert.equal(obs1!.cooldownRemainingMs, 5 * 60_000 - 10_000);
          assert.equal(obs1!.activeCooldowns[0]?.scope, "default");
          assert.equal(obs2!.state, "ready");
          assert.equal(obs2!.recentAssignments, 2);
          assert.equal(obs2!.recentAssignmentSharePct, 50);
          assert.equal(obs3!.recentAssignments, 2);

          // 3. Stale probe (checkedAt < failedAtMs) and partial multi-window recovery (5h=10%, 7d=100%) both hold cooldown.
          yield* Ref.set(providersRef, [
            makeCodex("codex_jane_secret", "alice@private-corp.internal", 0, 0, -0.02),
            c2,
            c3,
          ]);
          assert.equal(
            (yield* router.getObservabilitySnapshot(NOW + 20_000)).accounts[0]?.state,
            "cooling_down",
          );
          yield* Ref.set(providersRef, [
            makeCodex("codex_jane_secret", "alice@private-corp.internal", 10, 100, 0.02),
            c2,
            c3,
          ]);
          assert.equal(
            (yield* router.getObservabilitySnapshot(NOW + 25_000)).accounts[0]?.state,
            "cooling_down",
          );

          // 4. Repeated 429 escalates to 15m; fresh probe with all windows <100% displays ready without mutating Ref;
          //    after recovery, a subsequent 429 resets escalation back to 5m with exact deadline.
          yield* router.recordFailure({
            instanceId: c1Pii.instanceId,
            model: "gpt-6.2-sol",
            failedAtMs: NOW + 30_000,
          });
          assert.equal(
            (yield* router.getObservabilitySnapshot(NOW + 31_000)).accounts[0]?.activeCooldowns[0]
              ?.consecutiveFailures,
            2,
          );
          yield* Ref.set(providersRef, [
            makeCodex("codex_jane_secret", "alice@private-corp.internal", 10, 40, 0.03),
            c2,
            c3,
          ]);
          assert.equal(
            (yield* router.getObservabilitySnapshot(NOW + 2 * 60_000)).accounts[0]?.state,
            "ready",
          );
          // Read-only snapshot did not mutate cooldownsRef: reverting probe still reflects the unpruned cooldown until getCooldownStatus/recordFailure handles recovery.
          yield* Ref.set(providersRef, [
            makeCodex("codex_jane_secret", "alice@private-corp.internal", 10, 100, 0.02),
            c2,
            c3,
          ]);
          assert.equal(
            (yield* router.getObservabilitySnapshot(NOW + 2 * 60_000 + 1_000)).accounts[0]?.state,
            "cooling_down",
          );
          // Now restore fresh healthy probe and record a new failure: backoff resets to 5m (not 60m).
          yield* Ref.set(providersRef, [
            makeCodex("codex_jane_secret", "alice@private-corp.internal", 10, 40, 0.04),
            c2,
            c3,
          ]);
          const resetFailAt = NOW + 3 * 60_000;
          yield* router.recordFailure({
            instanceId: c1Pii.instanceId,
            model: "gpt-6.2-sol",
            failedAtMs: resetFailAt,
          });
          const resetEntry = (yield* router.getObservabilitySnapshot(resetFailAt + 1_000))
            .accounts[0]?.activeCooldowns[0];
          assert.equal(resetEntry?.consecutiveFailures, 1);
          assert.equal(Date.parse(resetEntry!.until), resetFailAt + 5 * 60_000);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "isolates stale instance cooldowns on account switch while keeping old account cooled down and handles >8 chain candidates",
    () =>
      Effect.gen(function* () {
        const codexModel = {
          slug: "gpt-6.2-sol",
          name: "Sol",
          isCustom: false,
          capabilities: null,
        };
        const makeCodex = (id: string, email: string, workspaceId?: string) =>
          makeProvider({
            id,
            driver: codexDriver,
            models: [codexModel],
            windows: [],
            email,
            ...(workspaceId ? { workspaceId } : {}),
            quotaMode: "off",
          });
        const switchedInstance = makeCodex("codex_switch_1", "old-account@example.com");
        const siblingOldInstance = makeCodex("codex_switch_2", "old-account@example.com");
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          switchedInstance,
          siblingOldInstance,
        ]);
        const settings = {
          providerInstances: {
            [switchedInstance.instanceId]: { driver: codexDriver, enabled: true },
            [siblingOldInstance.instanceId]: { driver: codexDriver, enabled: true },
          },
          projectSettingsOverrides: {},
        };
        const layer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Ref.get(providersRef),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
              ServerSettings.layerTest(settings),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () =>
                  Effect.succeed([switchedInstance.instanceId, siblingOldInstance.instanceId]),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          yield* router.recordFailure({
            instanceId: switchedInstance.instanceId,
            model: "gpt-6.2-sol",
            failedAtMs: NOW,
          });
          assert.isFalse(
            yield* router.isInstanceHealthyForModel({
              instanceId: switchedInstance.instanceId,
              model: "gpt-6.2-sol",
              projectId,
              nowMs: NOW + 1_000,
            }),
          );

          // Enriching the same account with a newly discovered workspaceId must preserve its active cooldown.
          yield* Ref.set(providersRef, [
            makeCodex("codex_switch_1", "old-account@example.com", "ws-old-1"),
            siblingOldInstance,
          ]);
          assert.isFalse(
            yield* router.isInstanceHealthyForModel({
              instanceId: switchedInstance.instanceId,
              model: "gpt-6.2-sol",
              projectId,
              nowMs: NOW + 1_500,
            }),
          );

          // Re-authenticating codex_switch_1 onto a brand-new account immediately restores health on that
          // instance while codex_switch_2 (still on old-account@example.com) stays cooled down.
          yield* Ref.set(providersRef, [
            makeCodex("codex_switch_1", "fresh-account@example.com"),
            siblingOldInstance,
          ]);
          assert.isTrue(
            yield* router.isInstanceHealthyForModel({
              instanceId: switchedInstance.instanceId,
              model: "gpt-6.2-sol",
              projectId,
              nowMs: NOW + 2_000,
            }),
          );
          assert.isFalse(
            yield* router.isInstanceHealthyForModel({
              instanceId: siblingOldInstance.instanceId,
              model: "gpt-6.2-sol",
              projectId,
              nowMs: NOW + 2_000,
            }),
          );
          const obs = yield* router.getObservabilitySnapshot(NOW + 2_000);
          assert.equal(obs.accounts[0]?.state, "ready");
          assert.equal(obs.accounts[1]?.state, "cooling_down");

          // New account's first 429 must start at 5m (never escalating from old-account's cooldown),
          // survive workspaceId enrichment, and clearing codex_switch_1's cooldown must keep sibling
          // codex_switch_2 (still on old-account) cooled down.
          yield* router.recordFailure({
            instanceId: switchedInstance.instanceId,
            model: "gpt-6.2-sol",
            failedAtMs: NOW + 3_000,
          });
          yield* Ref.set(providersRef, [
            makeCodex("codex_switch_1", "fresh-account@example.com", "ws-fresh-1"),
            siblingOldInstance,
          ]);
          assert.isFalse(
            yield* router.isInstanceHealthyForModel({
              instanceId: switchedInstance.instanceId,
              model: "gpt-6.2-sol",
              projectId,
              nowMs: NOW + 3_500,
            }),
          );
          const newAcctCooldown = yield* router.getCooldownStatus(
            switchedInstance.instanceId,
            NOW + 4_000,
          );
          assert.equal(newAcctCooldown.scopedCooldowns.length, 1);
          assert.equal(
            Date.parse(newAcctCooldown.scopedCooldowns[0]!.until),
            NOW + 3_000 + 5 * 60_000,
          );

          yield* router.clearCooldown({ instanceId: switchedInstance.instanceId });
          assert.isTrue(
            yield* router.isInstanceHealthyForModel({
              instanceId: switchedInstance.instanceId,
              model: "gpt-6.2-sol",
              projectId,
              nowMs: NOW + 5_000,
            }),
          );
          assert.isFalse(
            yield* router.isInstanceHealthyForModel({
              instanceId: siblingOldInstance.instanceId,
              model: "gpt-6.2-sol",
              projectId,
              nowMs: NOW + 5_000,
            }),
          );
        }).pipe(Effect.provide(layer));

        // selectForChain must validate past the 8th candidate when earlier accounts fail validation.
        const nineProviders = Array.from({ length: 9 }, (_, idx) =>
          makeCodex(`codex_chain_${idx + 1}`, `acct${idx + 1}@example.com`),
        );
        const nineSettings = {
          providerInstances: Object.fromEntries(
            nineProviders.map((entry) => [
              entry.instanceId,
              { driver: codexDriver, enabled: true },
            ]),
          ),
          projectSettingsOverrides: {},
        };
        const nineLayer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(nineProviders),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
              ServerSettings.layerTest(nineSettings),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed(nineProviders.map((entry) => entry.instanceId)),
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          const targetId = nineProviders[8]!.instanceId;
          const pick = yield* router.selectForChain({
            chain: [{ instanceId: nineProviders[0]!.instanceId, model: "gpt-6.2-sol" }],
            projectId,
            nowMs: NOW + 5_000,
            validateCandidate: (selection) => Effect.succeed(selection.instanceId === targetId),
          });
          assert.isTrue(Option.isSome(pick));
          if (Option.isSome(pick)) {
            assert.equal(pick.value.modelSelection.instanceId, targetId);
          }
        }).pipe(Effect.provide(nineLayer));
      }),
  );

  it.effect(
    "keeps shared 429 cooldown across sibling workspaceId enrichment and isolates Antigravity profileId switches",
    () =>
      Effect.gen(function* () {
        const codexModel = {
          slug: "gpt-6.2-sol",
          name: "Sol",
          isCustom: false,
          capabilities: null,
        };
        const agyOpusModel = {
          slug: "claude-opus-5-5",
          name: "Opus",
          isCustom: false,
          capabilities: null,
        };
        const codexA = makeProvider({
          id: "codex_sibling_a",
          driver: codexDriver,
          models: [codexModel],
          windows: [],
          email: "shared@example.com",
          quotaMode: "off",
        });
        const codexB = makeProvider({
          id: "codex_sibling_b",
          driver: codexDriver,
          models: [codexModel],
          windows: [],
          email: "shared@example.com",
          workspaceId: "ws-shared-1",
          quotaMode: "off",
        });
        const agyOne = makeProvider({
          id: "agy_switch_1",
          driver: agyDriver,
          models: [agyOpusModel],
          windows: [],
          profileId: "agy-profile-a",
          quotaMode: "off",
        });
        const agyTwo = makeProvider({
          id: "agy_switch_2",
          driver: agyDriver,
          models: [agyOpusModel],
          windows: [],
          profileId: "agy-profile-b",
          quotaMode: "off",
        });
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          codexA,
          codexB,
          agyOne,
          agyTwo,
        ]);
        const settings = {
          providerInstances: {
            [codexA.instanceId]: { driver: codexDriver, enabled: true },
            [codexB.instanceId]: { driver: codexDriver, enabled: true },
            [agyOne.instanceId]: { driver: agyDriver, enabled: true },
            [agyTwo.instanceId]: { driver: agyDriver, enabled: true },
          },
          projectSettingsOverrides: {},
        };
        const layer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Ref.get(providersRef),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
              ServerSettings.layerTest(settings),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () =>
                  Effect.succeed([
                    codexA.instanceId,
                    codexB.instanceId,
                    agyOne.instanceId,
                    agyTwo.instanceId,
                  ]),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;

          // Instance A (missing workspaceId) triggers 429; sibling B (enriched with workspaceId) must still hit shared cooldown.
          yield* router.recordFailure({
            instanceId: codexA.instanceId,
            model: "gpt-6.2-sol",
            failedAtMs: NOW,
          });
          assert.isFalse(
            yield* router.isInstanceHealthyForModel({
              instanceId: codexB.instanceId,
              model: "gpt-6.2-sol",
              projectId,
              nowMs: NOW + 1_000,
            }),
          );
          const bStatus = yield* router.getCooldownStatus(codexB.instanceId, NOW + 1_000);
          assert.equal(bStatus.scopedCooldowns.length, 1);
          const obsBeforeClear = yield* router.getObservabilitySnapshot(NOW + 1_000);
          const bObs = obsBeforeClear.accounts.find((account) => account.slotId === "codex#2");
          assert.equal(bObs?.state, "cooling_down");

          // Clearing cooldown via sibling B clears the shared alias entry.
          yield* router.clearCooldown({ instanceId: codexB.instanceId });
          assert.isTrue(
            yield* router.isInstanceHealthyForModel({
              instanceId: codexB.instanceId,
              model: "gpt-6.2-sol",
              projectId,
              nowMs: NOW + 2_000,
            }),
          );

          // Antigravity instance hitting 429 keeps cooldown while on same profileId, isolates sibling,
          // and clears stale instance cooldown immediately when profileId rotates on account switch.
          yield* router.recordFailure({
            instanceId: agyOne.instanceId,
            model: "claude-opus-5-5",
            failedAtMs: NOW + 3_000,
          });
          assert.isFalse(
            yield* router.isInstanceHealthyForModel({
              instanceId: agyOne.instanceId,
              model: "claude-opus-5-5",
              projectId,
              nowMs: NOW + 4_000,
            }),
          );
          assert.isTrue(
            yield* router.isInstanceHealthyForModel({
              instanceId: agyTwo.instanceId,
              model: "claude-opus-5-5",
              projectId,
              nowMs: NOW + 4_000,
            }),
          );

          yield* Ref.set(providersRef, [
            codexA,
            codexB,
            makeProvider({
              id: "agy_switch_1",
              driver: agyDriver,
              models: [agyOpusModel],
              windows: [],
              profileId: `agy-${NOW + 5_000}-fresh`,
              quotaMode: "off",
            }),
            agyTwo,
          ]);
          assert.isTrue(
            yield* router.isInstanceHealthyForModel({
              instanceId: agyOne.instanceId,
              model: "claude-opus-5-5",
              projectId,
              nowMs: NOW + 5_000,
            }),
          );

          // A late async 429 from the old account (failedAtMs < new profileId mintedAtMs) must not poison the new account.
          yield* router.recordFailure({
            instanceId: agyOne.instanceId,
            model: "claude-opus-5-5",
            failedAtMs: NOW + 4_500,
          });
          assert.isTrue(
            yield* router.isInstanceHealthyForModel({
              instanceId: agyOne.instanceId,
              model: "claude-opus-5-5",
              projectId,
              nowMs: NOW + 6_000,
            }),
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "isolates distinct workspaces for the same email, shares Antigravity fingerprint cooldowns across instances, and rejects pre-switch started runs",
    () =>
      Effect.gen(function* () {
        const codexModel = {
          slug: "gpt-6.2-sol",
          name: "Sol",
          isCustom: false,
          capabilities: null,
        };
        const agyOpusModel = {
          slug: "claude-opus-5-5",
          name: "Opus",
          isCustom: false,
          capabilities: null,
        };
        const makeCodex = (id: string, email: string, workspaceId?: string) =>
          makeProvider({
            id,
            driver: codexDriver,
            models: [codexModel],
            windows: [],
            email,
            ...(workspaceId ? { workspaceId } : {}),
            quotaMode: "off",
          });
        const makeAgy = (id: string, profileId: string, fingerprint?: string) =>
          makeProvider({
            id,
            driver: agyDriver,
            models: [agyOpusModel],
            windows: [],
            profileId,
            ...(fingerprint ? { fingerprint } : {}),
            quotaMode: "off",
          });

        const codexA = makeCodex("codex_ws_a_origin", "multiws@example.com");
        const codexB = makeCodex("codex_ws_a_sibling", "multiws@example.com", "ws-alpha");
        const codexC = makeCodex("codex_ws_b_other", "multiws@example.com", "ws-beta");
        const agy1 = makeAgy("agy_shared_1", `agy-${NOW - 10_000}-1`, "fp-google-shared");
        const agy2 = makeAgy("agy_shared_2", `agy-${NOW - 5_000}-2`, "fp-google-shared");
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          codexA,
          codexB,
          codexC,
          agy1,
          agy2,
        ]);
        const settings = {
          providerInstances: {
            [codexA.instanceId]: { driver: codexDriver, enabled: true },
            [codexB.instanceId]: { driver: codexDriver, enabled: true },
            [codexC.instanceId]: { driver: codexDriver, enabled: true },
            [agy1.instanceId]: { driver: agyDriver, enabled: true },
            [agy2.instanceId]: { driver: agyDriver, enabled: true },
          },
          projectSettingsOverrides: {},
        };
        const layer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Ref.get(providersRef),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
              ServerSettings.layerTest(settings),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () =>
                  Effect.succeed([
                    codexA.instanceId,
                    codexB.instanceId,
                    codexC.instanceId,
                    agy1.instanceId,
                    agy2.instanceId,
                  ]),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;

          // 1. Un-enriched codexA hits 429 while both ws-alpha and ws-beta exist for the same email.
          //    ws-beta must NOT hit codexA's cooldown and clearing ws-beta must NOT wipe codexA's cooldown.
          yield* router.recordFailure({
            instanceId: codexA.instanceId,
            model: "gpt-6.2-sol",
            failedAtMs: NOW,
          });
          assert.isFalse(
            yield* router.isInstanceHealthyForModel({
              instanceId: codexA.instanceId,
              model: "gpt-6.2-sol",
              projectId,
              nowMs: NOW + 1_000,
            }),
          );
          assert.isTrue(
            yield* router.isInstanceHealthyForModel({
              instanceId: codexC.instanceId,
              model: "gpt-6.2-sol",
              projectId,
              nowMs: NOW + 1_000,
            }),
          );
          yield* router.clearCooldown({ instanceId: codexC.instanceId });

          // 2. Once codexA enriches to ws-alpha, its cooldown upgrades in-place to ws-alpha:
          //    codexA and ws-alpha sibling codexB BOTH hit it, while ws-beta (codexC) stays healthy
          //    and clearing ws-beta still leaves ws-alpha cooled down.
          yield* Ref.set(providersRef, [
            makeCodex("codex_ws_a_origin", "multiws@example.com", "ws-alpha"),
            codexB,
            codexC,
            agy1,
            agy2,
          ]);
          assert.isFalse(
            yield* router.isInstanceHealthyForModel({
              instanceId: codexA.instanceId,
              model: "gpt-6.2-sol",
              projectId,
              nowMs: NOW + 2_000,
            }),
          );
          assert.isFalse(
            yield* router.isInstanceHealthyForModel({
              instanceId: codexB.instanceId,
              model: "gpt-6.2-sol",
              projectId,
              nowMs: NOW + 2_000,
            }),
          );
          assert.isTrue(
            yield* router.isInstanceHealthyForModel({
              instanceId: codexC.instanceId,
              model: "gpt-6.2-sol",
              projectId,
              nowMs: NOW + 2_000,
            }),
          );
          yield* router.clearCooldown({ instanceId: codexC.instanceId });
          assert.isFalse(
            yield* router.isInstanceHealthyForModel({
              instanceId: codexB.instanceId,
              model: "gpt-6.2-sol",
              projectId,
              nowMs: NOW + 2_500,
            }),
          );

          // 3. Two Antigravity instances with distinct login profileIds but the same verified
          //    credentialFingerprint share 429 cooldowns.
          yield* router.recordFailure({
            instanceId: agy1.instanceId,
            model: "claude-opus-5-5",
            failedAtMs: NOW + 3_000,
            startedAtMs: NOW + 2_800,
          });
          assert.isFalse(
            yield* router.isInstanceHealthyForModel({
              instanceId: agy1.instanceId,
              model: "claude-opus-5-5",
              projectId,
              nowMs: NOW + 3_500,
            }),
          );
          assert.isFalse(
            yield* router.isInstanceHealthyForModel({
              instanceId: agy2.instanceId,
              model: "claude-opus-5-5",
              projectId,
              nowMs: NOW + 3_500,
            }),
          );

          // 4. Switching agy1 to a different Google account (rotated profileId, cleared usage before
          //    new fingerprint loads) immediately unblocks agy1 while agy2 stays cooled down.
          yield* Ref.set(providersRef, [
            makeCodex("codex_ws_a_origin", "multiws@example.com", "ws-alpha"),
            codexB,
            codexC,
            makeAgy("agy_shared_1", `agy-${NOW + 5_000}-3`),
            agy2,
          ]);
          assert.isTrue(
            yield* router.isInstanceHealthyForModel({
              instanceId: agy1.instanceId,
              model: "claude-opus-5-5",
              projectId,
              nowMs: NOW + 5_100,
            }),
          );
          assert.isFalse(
            yield* router.isInstanceHealthyForModel({
              instanceId: agy2.instanceId,
              model: "claude-opus-5-5",
              projectId,
              nowMs: NOW + 5_100,
            }),
          );

          // 5. An in-flight run started BEFORE the account switch (startedAtMs < mintedAtMs) that
          //    completes AFTER the switch (failedAtMs > mintedAtMs) must NOT cool down the new account.
          yield* router.recordFailure({
            instanceId: agy1.instanceId,
            model: "claude-opus-5-5",
            startedAtMs: NOW + 4_000,
            failedAtMs: NOW + 6_000,
          });
          assert.isTrue(
            yield* router.isInstanceHealthyForModel({
              instanceId: agy1.instanceId,
              model: "claude-opus-5-5",
              projectId,
              nowMs: NOW + 6_500,
            }),
          );

          // 6. Conversely, a valid 429 started right after the account switch (startedAtMs >= mintedAtMs)
          //    must NOT be discarded even when a later routing query observes the switch at a later time.
          yield* Ref.set(providersRef, [
            makeCodex("codex_ws_a_origin", "multiws@example.com", "ws-alpha"),
            codexB,
            codexC,
            makeAgy("agy_shared_1", `agy-${NOW + 7_000}-4`, "fp-google-new"),
            agy2,
          ]);
          // Unrelated routing query observes the switch at NOW + 7_400 (after the new run started at NOW + 7_200).
          assert.isTrue(
            yield* router.isInstanceHealthyForModel({
              instanceId: agy1.instanceId,
              model: "claude-opus-5-5",
              projectId,
              nowMs: NOW + 7_400,
            }),
          );
          yield* router.recordFailure({
            instanceId: agy1.instanceId,
            model: "claude-opus-5-5",
            startedAtMs: NOW + 7_200,
            failedAtMs: NOW + 7_500,
          });
          assert.isFalse(
            yield* router.isInstanceHealthyForModel({
              instanceId: agy1.instanceId,
              model: "claude-opus-5-5",
              projectId,
              nowMs: NOW + 7_600,
            }),
          );
        }).pipe(Effect.provide(layer));

        // 7. Two un-enriched instances on the same multi-workspace email must not cross-block,
        //    cross-clear, or overwrite each other before enriching to their respective workspaces.
        const unenrichedA = makeCodex("codex_unenriched_a", "dual@example.com");
        const unenrichedB = makeCodex("codex_unenriched_b", "dual@example.com");
        const proofAlpha = makeCodex("codex_proof_alpha", "dual@example.com", "ws-alpha");
        const proofBeta = makeCodex("codex_proof_beta", "dual@example.com", "ws-beta");
        const dualProvidersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          unenrichedA,
          unenrichedB,
          proofAlpha,
          proofBeta,
        ]);
        const dualLayer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Ref.get(dualProvidersRef),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
              ServerSettings.layerTest({
                providerInstances: {
                  [unenrichedA.instanceId]: { driver: codexDriver, enabled: true },
                  [unenrichedB.instanceId]: { driver: codexDriver, enabled: true },
                  [proofAlpha.instanceId]: { driver: codexDriver, enabled: true },
                  [proofBeta.instanceId]: { driver: codexDriver, enabled: true },
                },
                projectSettingsOverrides: {},
              }),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () =>
                  Effect.succeed([
                    unenrichedA.instanceId,
                    unenrichedB.instanceId,
                    proofAlpha.instanceId,
                    proofBeta.instanceId,
                  ]),
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          yield* router.recordFailure({
            instanceId: unenrichedA.instanceId,
            model: "gpt-6.2-sol",
            failedAtMs: NOW,
          });
          // unenrichedB must NOT be blocked by unenrichedA when multiple workspaces exist,
          // and clearing unenrichedB must NOT delete unenrichedA's cooldown.
          assert.isTrue(
            yield* router.isInstanceHealthyForModel({
              instanceId: unenrichedB.instanceId,
              model: "gpt-6.2-sol",
              projectId,
              nowMs: NOW + 1_000,
            }),
          );
          yield* router.clearCooldown({ instanceId: unenrichedB.instanceId });
          assert.isFalse(
            yield* router.isInstanceHealthyForModel({
              instanceId: unenrichedA.instanceId,
              model: "gpt-6.2-sol",
              projectId,
              nowMs: NOW + 1_200,
            }),
          );
          // Both unenrichedA and unenrichedB failing must stay isolated so each upgrades to its own workspace.
          yield* router.recordFailure({
            instanceId: unenrichedB.instanceId,
            model: "gpt-6.2-sol",
            failedAtMs: NOW + 1_500,
          });
          yield* Ref.set(dualProvidersRef, [
            makeCodex("codex_unenriched_a", "dual@example.com", "ws-alpha"),
            makeCodex("codex_unenriched_b", "dual@example.com", "ws-beta"),
            proofAlpha,
            proofBeta,
          ]);
          assert.isFalse(
            yield* router.isInstanceHealthyForModel({
              instanceId: proofAlpha.instanceId,
              model: "gpt-6.2-sol",
              projectId,
              nowMs: NOW + 2_000,
            }),
          );
          assert.isFalse(
            yield* router.isInstanceHealthyForModel({
              instanceId: proofBeta.instanceId,
              model: "gpt-6.2-sol",
              projectId,
              nowMs: NOW + 2_000,
            }),
          );
        }).pipe(Effect.provide(dualLayer));
      }),
  );

  it.effect(
    "persists quota_account_health across SQLite restarts, clamps 2h clock skew, and clears auth failure on tokenFingerprint change",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-quota-health-sqlite-" });
        const dbPath = path.join(tempDir, "statev2.sqlite");
        const sqliteLayer = NodeSqliteClient.layer({ filename: dbPath });

        // Run migrations including 135_QuotaAccountHealth.
        yield* runMigrations().pipe(Effect.provide(sqliteLayer));

        const acctA = makeProvider({
          id: "codex_a",
          driver: codexDriver,
          email: "a@example.com",
          fingerprint: "fp-a-v1",
          models: [{ slug: "gpt-6.2-sol", name: "Sol", isCustom: false, capabilities: null }],
          windows: [
            { id: "primary", kind: "session", label: "5h", usedPercent: 10, resetsAt: iso(5) },
          ],
        });
        const acctB = makeProvider({
          id: "codex_b",
          driver: codexDriver,
          email: "b@example.com",
          fingerprint: "fp-b-v1",
          models: [{ slug: "gpt-6.2-sol", name: "Sol", isCustom: false, capabilities: null }],
          windows: [
            { id: "primary", kind: "session", label: "5h", usedPercent: 10, resetsAt: iso(5) },
          ],
        });
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([acctA, acctB]);
        const settings = {
          providerInstances: {
            [acctA.instanceId]: { driver: codexDriver, enabled: true },
            [acctB.instanceId]: { driver: codexDriver, enabled: true },
          },
          projectSettingsOverrides: {},
        };

        const makeRouterLayer = () =>
          QuotaRoutingService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                sqliteLayer,
                Layer.mock(ProviderRegistry.ProviderRegistry)({
                  getProviders: Ref.get(providersRef),
                }),
                Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
                ServerSettings.layerTest(settings),
                Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                  list: () => Effect.succeed([acctA.instanceId, acctB.instanceId]),
                }),
              ),
            ),
          );

        // Session 1: record a 10h cooldown on acctA (to test 2h startup clamp) and an auth failure on acctB.
        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          yield* router.recordFailure({
            instanceId: acctA.instanceId,
            model: "gpt-6.2-sol",
            resetAt: iso(10),
            failedAtMs: NOW,
          });
          yield* router.recordFailure({
            instanceId: acctB.instanceId,
            accountWide: true,
            failureKind: "auth",
            failedAtMs: NOW,
          });
        }).pipe(Effect.provide(makeRouterLayer()));

        // Verify rows exist in SQLite.
        const rowCount = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql`SELECT entity_key, scope, failure_kind FROM quota_account_health`;
          return rows.length;
        }).pipe(Effect.provide(sqliteLayer));
        assert.isAbove(rowCount, 0);

        // Session 2 (simulated server restart): acctA cooldown survives but is clamped to <= 2h from boot;
        // acctB auth failure persists until tokenFingerprint changes.
        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          const statusA = yield* router.getCooldownStatus(acctA.instanceId, NOW + 60_000);
          assert.equal(statusA.scopedCooldowns.length, 1);
          const untilMs = Date.parse(statusA.scopedCooldowns[0]!.until);
          assert.isAtMost(untilMs, NOW + 2 * 3_600_000);
          assert.isAbove(untilMs, NOW + 3_600_000);

          assert.isFalse(
            yield* router.isInstanceHealthyForModel({
              instanceId: acctB.instanceId,
              model: "gpt-6.2-sol",
              projectId,
              nowMs: NOW + 60_000,
            }),
          );

          // Rotating acctB's credential fingerprint automatically clears the old auth failure.
          yield* Ref.set(providersRef, [
            acctA,
            makeProvider({
              id: "codex_b",
              driver: codexDriver,
              email: "b@example.com",
              fingerprint: "fp-b-v2-reauthed",
              models: [{ slug: "gpt-6.2-sol", name: "Sol", isCustom: false, capabilities: null }],
              windows: [
                { id: "primary", kind: "session", label: "5h", usedPercent: 10, resetsAt: iso(5) },
              ],
            }),
          ]);
          assert.isTrue(
            yield* router.isInstanceHealthyForModel({
              instanceId: acctB.instanceId,
              model: "gpt-6.2-sol",
              projectId,
              nowMs: NOW + 61_000,
            }),
          );
        }).pipe(Effect.provide(makeRouterLayer()));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "opens account circuit breaker after 3 transient 5xx failures, allows a single half-open probe, and closes on success",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const acctA = makeProvider({
          id: "claude_a",
          driver: claudeDriver,
          email: "a@example.com",
          models: [{ slug: "claude-opus-5-5", name: "Opus", isCustom: false, capabilities: null }],
          windows: [
            { id: "five_hour", kind: "session", label: "5h", usedPercent: 10, resetsAt: iso(5) },
          ],
        });
        const acctB = makeProvider({
          id: "claude_b",
          driver: claudeDriver,
          email: "b@example.com",
          models: [{ slug: "claude-opus-5-5", name: "Opus", isCustom: false, capabilities: null }],
          windows: [
            { id: "five_hour", kind: "session", label: "5h", usedPercent: 50, resetsAt: iso(5) },
          ],
        });
        const settings = {
          providerInstances: {
            [acctA.instanceId]: { driver: claudeDriver, enabled: true },
            [acctB.instanceId]: { driver: claudeDriver, enabled: true },
          },
          projectSettingsOverrides: {},
        };
        const layer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([acctA, acctB]),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
              ServerSettings.layerTest(settings),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([acctA.instanceId, acctB.instanceId]),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          const s1 = yield* router.recordTransientFailure({
            instanceId: acctA.instanceId,
            failedAtMs: NOW,
          });
          assert.equal(s1.state, "closed");
          const s2 = yield* router.recordTransientFailure({
            instanceId: acctA.instanceId,
            failedAtMs: NOW + 5_000,
          });
          assert.equal(s2.state, "closed");
          const s3 = yield* router.recordTransientFailure({
            instanceId: acctA.instanceId,
            failedAtMs: NOW + 10_000,
          });
          assert.equal(s3.state, "open");

          // While open, traffic skips acctA and routes to acctB.
          const duringOpen = yield* router.selectForModel({
            model: "claude-opus-5-5",
            projectId,
            balanceAccounts: false,
            nowMs: NOW + 20_000,
          });
          assert.equal(Option.getOrThrow(duringOpen).modelSelection.instanceId, acctB.instanceId);

          // After 60s open duration, acctA enters half_open and allows exactly 1 probe request.
          const afterOpen = NOW + 10_000 + QuotaRoutingService.CIRCUIT_OPEN_DURATION_MS + 1_000;
          assert.equal(
            (yield* router.getCircuitState(acctA.instanceId, afterOpen)).state,
            "half_open",
          );
          const probe = yield* router.selectForModel({
            model: "claude-opus-5-5",
            projectId,
            balanceAccounts: false,
            nowMs: afterOpen,
          });
          assert.equal(Option.getOrThrow(probe).modelSelection.instanceId, acctA.instanceId);

          // Second concurrent request while probe is in flight skips acctA.
          const secondWhileProbing = yield* router.selectForModel({
            model: "claude-opus-5-5",
            projectId,
            balanceAccounts: false,
            nowMs: afterOpen + 1_000,
          });
          assert.equal(
            Option.getOrThrow(secondWhileProbing).modelSelection.instanceId,
            acctB.instanceId,
          );

          // Probe success closes circuit.
          yield* router.recordSuccess({ instanceId: acctA.instanceId });
          assert.equal(
            (yield* router.getCircuitState(acctA.instanceId, afterOpen + 2_000)).state,
            "closed",
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "enforces gentle per-native-account concurrency cap (default 2 active turns) and lazily refreshes stale candidates",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const refreshed = yield* Ref.make<ReadonlyArray<ProviderInstanceId>>([]);
        const staleA = makeProvider({
          id: "agy_stale",
          driver: agyDriver,
          email: "a@example.com",
          checkedAtOffsetHours: -2,
          models: [{ slug: "gemini-4-neon", name: "Neon", isCustom: false, capabilities: null }],
          windows: [
            { id: "gemini-5h", kind: "session", label: "5h", usedPercent: 10, resetsAt: iso(5) },
          ],
        });
        const freshB = makeProvider({
          id: "agy_fresh",
          driver: agyDriver,
          email: "b@example.com",
          checkedAtOffsetHours: 0,
          models: [{ slug: "gemini-4-neon", name: "Neon", isCustom: false, capabilities: null }],
          windows: [
            { id: "gemini-5h", kind: "session", label: "5h", usedPercent: 30, resetsAt: iso(5) },
          ],
        });
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([staleA, freshB]);
        const settings = {
          providerInstances: {
            [staleA.instanceId]: { driver: agyDriver, enabled: true },
            [freshB.instanceId]: { driver: agyDriver, enabled: true },
          },
          projectSettingsOverrides: {},
        };
        const layer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Ref.get(providersRef),
                refreshUsageLimits: (id) =>
                  Effect.gen(function* () {
                    if (id !== undefined) {
                      yield* Ref.update(refreshed, (list) => [...list, id]);
                      yield* Ref.update(providersRef, (list) =>
                        list.map((p) =>
                          p.instanceId === id
                            ? {
                                ...p,
                                usageLimits: {
                                  checkedAt: iso(0),
                                  windows: [
                                    {
                                      id: "gemini-5h",
                                      kind: "session",
                                      label: "5h",
                                      usedPercent: 10,
                                      resetsAt: iso(5),
                                    },
                                  ],
                                },
                              }
                            : p,
                        ),
                      );
                    }
                  }),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
              ServerSettings.layerTest(settings),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([staleA.instanceId, freshB.instanceId]),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          // First selectForModel lazily refreshes ONLY staleA (not freshB).
          const pick1 = yield* router.selectForModel({
            model: "gemini-4-neon",
            projectId,
            balanceAccounts: false,
            nowMs: NOW,
          });
          assert.equal(Option.getOrThrow(pick1).modelSelection.instanceId, staleA.instanceId);
          assert.deepEqual(yield* Ref.get(refreshed), [staleA.instanceId]);

          // Register 2 active turns on staleA -> cap reached, next selection spills over to freshB.
          yield* router.registerActiveTurn({ instanceId: staleA.instanceId, runId: "run:1" });
          yield* router.registerActiveTurn({ instanceId: staleA.instanceId, runId: "run:2" });
          assert.equal(yield* router.getActiveTurnCount(staleA.instanceId), 2);

          const pick2 = yield* router.selectForModel({
            model: "gemini-4-neon",
            projectId,
            balanceAccounts: false,
            nowMs: NOW,
          });
          assert.equal(Option.getOrThrow(pick2).modelSelection.instanceId, freshB.instanceId);

          // Releasing one turn re-enables staleA.
          yield* router.releaseActiveTurn({ instanceId: staleA.instanceId, runId: "run:1" });
          const pick3 = yield* router.selectForModel({
            model: "gemini-4-neon",
            projectId,
            balanceAccounts: false,
            nowMs: NOW,
          });
          assert.equal(Option.getOrThrow(pick3).modelSelection.instanceId, staleA.instanceId);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "atomically reserves pending concurrency slots during parallel selectForModel bursts and releases them on cancel or TTL",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const onlyA = makeProvider({
          id: "codex_only",
          driver: codexDriver,
          email: "solo@example.com",
          models: [{ slug: "gpt-6.2-sol", name: "Sol", isCustom: false, capabilities: null }],
          windows: [
            { id: "primary", kind: "session", label: "5h", usedPercent: 10, resetsAt: iso(5) },
          ],
        });
        const settings = {
          providerInstances: {
            [onlyA.instanceId]: { driver: codexDriver, enabled: true },
          },
          projectSettingsOverrides: {},
        };
        const layer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([onlyA]),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
              ServerSettings.layerTest(settings),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([onlyA.instanceId]),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          // 3 concurrent selections against a single account (cap 2) -> only 2 succeed.
          const picks = yield* Effect.all(
            [
              router.selectForModel({
                model: "gpt-6.2-sol",
                projectId,
                balanceAccounts: false,
                nowMs: NOW,
              }),
              router.selectForModel({
                model: "gpt-6.2-sol",
                projectId,
                balanceAccounts: false,
                nowMs: NOW,
              }),
              router.selectForModel({
                model: "gpt-6.2-sol",
                projectId,
                balanceAccounts: false,
                nowMs: NOW,
              }),
            ],
            { concurrency: "unbounded" },
          );
          assert.equal(picks.filter(Option.isSome).length, 2);
          assert.equal(picks.filter(Option.isNone).length, 1);

          // Idempotent registerActiveTurn: repeated running event for run:p1 must NOT consume run:p2's pending slot.
          yield* router.registerActiveTurn({ instanceId: onlyA.instanceId, runId: "run:p1" });
          yield* router.registerActiveTurn({ instanceId: onlyA.instanceId, runId: "run:p1" });
          assert.isTrue(
            Option.isNone(
              yield* router.selectForModel({
                model: "gpt-6.2-sol",
                projectId,
                balanceAccounts: false,
                nowMs: NOW,
              }),
            ),
          );

          // Completing run:p1 frees its active slot; a second terminal release (e.g. rolled_back) must NOT evict run:p2's pending slot.
          yield* router.releaseActiveTurn({ instanceId: onlyA.instanceId, runId: "run:p1" });
          yield* router.releaseActiveTurn({ instanceId: onlyA.instanceId, runId: "run:p1" });
          // Now 1 pending slot (from pick 2) remains -> 1 more selection succeeds, then cap 2 is reached again!
          const afterRelease = yield* router.selectForModel({
            model: "gpt-6.2-sol",
            projectId,
            balanceAccounts: false,
            nowMs: NOW,
          });
          assert.isTrue(Option.isSome(afterRelease));
          assert.isTrue(
            Option.isNone(
              yield* router.selectForModel({
                model: "gpt-6.2-sol",
                projectId,
                balanceAccounts: false,
                nowMs: NOW,
              }),
            ),
          );

          // Advancing past the 20s pending reservation TTL automatically expires unstarted pending slots.
          yield* TestClock.adjust("21 seconds");
          const afterTtlExpiry = yield* router.selectForModel({
            model: "gpt-6.2-sol",
            projectId,
            balanceAccounts: false,
            nowMs: NOW + 21_000,
          });
          assert.isTrue(Option.isSome(afterTtlExpiry));
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "aligns circuit breaker across sibling aliases, holds half-open probe while running, releases on cancel, and skips cooled/open accounts in lazy refresh",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const refreshed = yield* Ref.make<ReadonlyArray<ProviderInstanceId>>([]);
        const alias1 = makeProvider({
          id: "claude_alias_1",
          driver: claudeDriver,
          email: "shared@example.com",
          checkedAtOffsetHours: -2,
          models: [{ slug: "claude-opus-5-5", name: "Opus", isCustom: false, capabilities: null }],
          windows: [
            { id: "five_hour", kind: "session", label: "5h", usedPercent: 10, resetsAt: iso(5) },
          ],
        });
        const alias2 = makeProvider({
          id: "claude_alias_2",
          driver: claudeDriver,
          email: "shared@example.com",
          checkedAtOffsetHours: 0,
          models: [{ slug: "claude-opus-5-5", name: "Opus", isCustom: false, capabilities: null }],
          windows: [
            { id: "five_hour", kind: "session", label: "5h", usedPercent: 15, resetsAt: iso(5) },
          ],
        });
        const healthyB = makeProvider({
          id: "claude_healthy_b",
          driver: claudeDriver,
          email: "healthy@example.com",
          checkedAtOffsetHours: -2,
          models: [{ slug: "claude-opus-5-5", name: "Opus", isCustom: false, capabilities: null }],
          windows: [
            { id: "five_hour", kind: "session", label: "5h", usedPercent: 40, resetsAt: iso(5) },
          ],
        });
        const settings = {
          providerInstances: {
            [alias1.instanceId]: { driver: claudeDriver, enabled: true },
            [alias2.instanceId]: { driver: claudeDriver, enabled: true },
            [healthyB.instanceId]: { driver: claudeDriver, enabled: true },
          },
          projectSettingsOverrides: {},
        };
        const layer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([alias1, alias2, healthyB]),
                refreshUsageLimits: (id) =>
                  id === undefined ? Effect.void : Ref.update(refreshed, (list) => [...list, id]),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
              ServerSettings.layerTest(settings),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () =>
                  Effect.succeed([alias1.instanceId, alias2.instanceId, healthyB.instanceId]),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          // 3x 5xx on alias1 opens circuit for BOTH alias1 and alias2 (same underlying account).
          yield* router.recordTransientFailure({ instanceId: alias1.instanceId, failedAtMs: NOW });
          yield* router.recordTransientFailure({
            instanceId: alias1.instanceId,
            failedAtMs: NOW + 1_000,
          });
          yield* router.recordTransientFailure({
            instanceId: alias1.instanceId,
            failedAtMs: NOW + 2_000,
          });
          assert.equal(
            (yield* router.getCircuitState(alias2.instanceId, NOW + 3_000)).state,
            "open",
          );

          // While open, selectForModel skips both aliases AND lazy refresh skips open alias1 (refreshes only healthyB).
          const duringOpen = yield* router.selectForModel({
            model: "claude-opus-5-5",
            projectId,
            balanceAccounts: false,
            nowMs: NOW + 3_000,
          });
          assert.equal(
            Option.getOrThrow(duringOpen).modelSelection.instanceId,
            healthyB.instanceId,
          );
          assert.deepEqual(yield* Ref.get(refreshed), [healthyB.instanceId]);

          // After open cooldown, one sibling alias claims the single half-open probe; registering it as running holds exclusivity past 30s.
          const afterOpen = NOW + 2_000 + QuotaRoutingService.CIRCUIT_OPEN_DURATION_MS + 1_000;
          const probe = yield* router.selectForModel({
            model: "claude-opus-5-5",
            projectId,
            balanceAccounts: false,
            nowMs: afterOpen,
          });
          const probeInstanceId = Option.getOrThrow(probe).modelSelection.instanceId;
          assert.isTrue(
            probeInstanceId === alias1.instanceId || probeInstanceId === alias2.instanceId,
          );
          yield* router.registerActiveTurn({
            instanceId: probeInstanceId,
            runId: "run:long-probe",
          });

          // Even 40s later (> 20s startup lease), neither alias1 nor alias2 admits a second concurrent probe.
          const whileLongProbeRunning = yield* router.selectForModel({
            model: "claude-opus-5-5",
            projectId,
            balanceAccounts: false,
            nowMs: afterOpen + 40_000,
          });
          assert.equal(
            Option.getOrThrow(whileLongProbeRunning).modelSelection.instanceId,
            healthyB.instanceId,
          );

          // A late 5xx from an unrelated historical run must NOT clobber or pre-empt the active half-open probe.
          const nonHolderFailure = yield* router.recordTransientFailure({
            instanceId: probeInstanceId,
            runId: "run:unrelated-old-5xx",
            failedAtMs: afterOpen + 40_500,
          });
          assert.equal(nonHolderFailure.state, "half_open");
          assert.isTrue(nonHolderFailure.halfOpenProbeInFlight);

          // Cancelling the probe releases the probe lock while staying half_open so the next request can probe.
          yield* router.releaseActiveTurn({
            instanceId: probeInstanceId,
            runId: "run:long-probe",
          });
          yield* router.releaseHalfOpenProbe({
            instanceId: probeInstanceId,
            runId: "run:long-probe",
          });
          const stateAfterCancel = yield* router.getCircuitState(
            probeInstanceId,
            afterOpen + 41_000,
          );
          assert.equal(stateAfterCancel.state, "half_open");
          assert.isFalse(stateAfterCancel.halfOpenProbeInFlight);

          const retryProbe = yield* router.selectForModel({
            model: "claude-opus-5-5",
            projectId,
            balanceAccounts: false,
            nowMs: afterOpen + 42_000,
          });
          const retryInstanceId = Option.getOrThrow(retryProbe).modelSelection.instanceId;
          assert.isTrue(
            retryInstanceId === alias1.instanceId || retryInstanceId === alias2.instanceId,
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "ignores late transient 5xx failures whose run started before an account switch on the same instance",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const beforeSwitch = makeProvider({
          id: "codex_relogin",
          driver: codexDriver,
          email: "old-account@example.com",
          models: [{ slug: "gpt-6.2-sol", name: "Sol", isCustom: false, capabilities: null }],
          windows: [
            { id: "primary", kind: "session", label: "5h", usedPercent: 10, resetsAt: iso(5) },
          ],
        });
        const afterSwitch = makeProvider({
          id: "codex_relogin",
          driver: codexDriver,
          email: "new-account@example.com",
          models: [{ slug: "gpt-6.2-sol", name: "Sol", isCustom: false, capabilities: null }],
          windows: [
            { id: "primary", kind: "session", label: "5h", usedPercent: 10, resetsAt: iso(5) },
          ],
        });
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([beforeSwitch]);
        const settings = {
          providerInstances: {
            [beforeSwitch.instanceId]: { driver: codexDriver, enabled: true },
          },
          projectSettingsOverrides: {},
        };
        const layer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Ref.get(providersRef),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
              ServerSettings.layerTest(settings),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([beforeSwitch.instanceId]),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          // Start a run on the old account at T+1s (binds runId -> old accountKey without any mintedAtMs).
          yield* router.registerActiveTurn({
            instanceId: beforeSwitch.instanceId,
            runId: "run:pre-switch-5xx",
          });
          // Switch to new account at T+10s.
          yield* Ref.set(providersRef, [afterSwitch]);
          assert.isTrue(
            yield* router.isInstanceHealthyForModel({
              instanceId: afterSwitch.instanceId,
              model: "gpt-6.2-sol",
              projectId,
              nowMs: NOW + 10_000,
            }),
          );
          yield* router.releaseActiveTurn({
            instanceId: afterSwitch.instanceId,
            runId: "run:pre-switch-5xx",
          });
          // Late 5xx at T+12s from run:pre-switch-5xx (even with startedAtMs at T+1s and no mintedAtMs) must be ignored.
          const status = yield* router.recordTransientFailure({
            instanceId: afterSwitch.instanceId,
            runId: "run:pre-switch-5xx",
            startedAtMs: NOW + 1_000,
            failedAtMs: NOW + 12_000,
          });
          assert.equal(status.state, "closed");
          assert.equal(status.failureCount, 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "exposes structured read-only skipReasons, concurrency usage, and 5h window summary in getObservabilitySnapshot",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const resetsAt = iso(4);
        const model = { slug: "gpt-6.2-sol", name: "Sol", isCustom: false, capabilities: null };
        const softAccount = makeProvider({
          id: "codex_soft_obs",
          driver: codexDriver,
          models: [model],
          windows: [
            {
              id: "primary",
              label: "5h window",
              kind: "session",
              usedPercent: 92,
              windowDurationMins: 300,
              resetsAt,
            },
          ],
          profileId: "prof-soft",
        });
        const exhaustedAccount = makeProvider({
          id: "codex_exhausted_obs",
          driver: codexDriver,
          models: [model],
          windows: [
            {
              id: "primary",
              label: "5h window",
              kind: "session",
              usedPercent: 100,
              windowDurationMins: 300,
              resetsAt,
            },
          ],
          profileId: "prof-exhausted",
        });
        const reviewModel = {
          slug: "gpt-5-review-only",
          name: "Review Only",
          isCustom: false,
          capabilities: null,
        };
        const reviewAccount = makeProvider({
          id: "codex_review_obs",
          driver: codexDriver,
          models: [reviewModel],
          windows: [
            {
              id: "primary",
              label: "5h window",
              kind: "session",
              usedPercent: 25,
              windowDurationMins: 300,
              resetsAt,
            },
          ],
          profileId: "prof-review",
        });
        const healthyPeerAccount = makeProvider({
          id: "codex_healthy_obs",
          driver: codexDriver,
          models: [model],
          windows: [
            {
              id: "primary",
              label: "5h window",
              kind: "session",
              usedPercent: 20,
              windowDurationMins: 300,
              resetsAt,
            },
          ],
          profileId: "prof-healthy",
        });
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          softAccount,
          exhaustedAccount,
          reviewAccount,
          healthyPeerAccount,
        ]);
        const settings = {
          providerInstances: {
            [softAccount.instanceId]: { driver: codexDriver, enabled: true, routingPriority: 1 },
            [exhaustedAccount.instanceId]: {
              driver: codexDriver,
              enabled: true,
              routingPriority: 2,
            },
            [reviewAccount.instanceId]: { driver: codexDriver, enabled: true, routingPriority: 3 },
            [healthyPeerAccount.instanceId]: {
              driver: codexDriver,
              enabled: true,
              routingPriority: 4,
            },
          },
          modelOrchestration: {
            enabled: true,
            primaryOrchestrator: { instanceId: softAccount.instanceId, model: "gpt-6.2-sol" },
            roleBindings: {
              review: {
                primary: { instanceId: reviewAccount.instanceId, model: reviewModel.slug },
                fallbacks: [],
              },
            },
          },
          projectSettingsOverrides: {},
        };
        const layer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Ref.get(providersRef),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
              ServerSettings.layerTest(settings),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () =>
                  Effect.succeed([
                    softAccount.instanceId,
                    exhaustedAccount.instanceId,
                    reviewAccount.instanceId,
                    healthyPeerAccount.instanceId,
                    ProviderInstanceId.make("codex_busy_peer"),
                  ]),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          // Saturate concurrency (2/2) and trigger burst cooldown on softAccount.
          yield* router.registerActiveTurn({ instanceId: softAccount.instanceId, runId: "run:1" });
          yield* router.registerActiveTurn({ instanceId: softAccount.instanceId, runId: "run:2" });
          yield* router.recordFailure({
            instanceId: softAccount.instanceId,
            model: "gpt-6.2-sol",
            failedAtMs: NOW,
          });
          // Trip circuit breaker on reviewAccount (3 consecutive transient failures).
          for (let i = 0; i < 3; i += 1) {
            yield* router.recordTransientFailure({
              instanceId: reviewAccount.instanceId,
              failedAtMs: NOW + i * 1_000,
            });
          }

          const snap = yield* router.getObservabilitySnapshot(NOW + 5_000);
          const softObs = snap.accounts.find((a) => a.slotId === "codex#1");
          const exhaustedObs = snap.accounts.find((a) => a.slotId === "codex#2");
          const reviewObs = snap.accounts.find((a) => a.slotId === "codex#3");

          assert.equal(softObs?.activeConcurrency, 2);
          assert.equal(softObs?.maxConcurrency, 2);
          assert.deepEqual(softObs?.fiveHourWindow, { remainingPercent: 8, resetsAt });
          assert.includeMembers(
            [...(softObs?.skipReasons ?? [])],
            ["concurrency_capped", "soft_threshold_handoff", "burst_pause"],
          );

          assert.deepEqual(exhaustedObs?.fiveHourWindow, {
            remainingPercent: 0,
            resetsAt,
          });
          assert.includeMembers([...(exhaustedObs?.skipReasons ?? [])], ["quota_exhausted"]);

          assert.equal(reviewObs?.state, "cooling_down");
          assert.deepEqual(reviewObs?.fiveHourWindow, {
            remainingPercent: 75,
            resetsAt,
          });
          assert.includeMembers(
            [...(reviewObs?.skipReasons ?? [])],
            ["circuit_open", "review_isolated"],
          );

          // Partial model-family exhaustion (3p-5h at 100% while gemini-5h is 10%) must NOT mark
          // the whole account as quota_exhausted, and a peer at 85% (>=80%) must NOT trigger soft_threshold_handoff.
          const agyDriver = ProviderDriverKind.make("antigravity");
          const partialAgy = makeProvider({
            id: "agy_partial_obs",
            driver: agyDriver,
            models: [
              { slug: "claude-opus-5-5", name: "Opus", isCustom: false, capabilities: null },
              { slug: "gemini-4-neon", name: "Neon", isCustom: false, capabilities: null },
            ],
            windows: [
              {
                id: "3p-5h",
                label: "3P 5h",
                kind: "session",
                usedPercent: 100,
                windowDurationMins: 300,
                resetsAt,
              },
              {
                id: "gemini-5h",
                label: "Gemini 5h",
                kind: "session",
                usedPercent: 10,
                windowDurationMins: 300,
                resetsAt,
              },
            ],
            profileId: "prof-agy-partial",
          });
          const busyPeer = makeProvider({
            id: "codex_busy_peer",
            driver: codexDriver,
            models: [model],
            windows: [
              {
                id: "primary",
                label: "5h window",
                kind: "session",
                usedPercent: 85,
                windowDurationMins: 300,
                resetsAt,
              },
            ],
            profileId: "prof-busy-peer",
          });
          yield* Ref.set(providersRef, [softAccount, busyPeer, partialAgy]);
          const snap2 = yield* router.getObservabilitySnapshot(NOW + 5_000);
          const agyObs = snap2.accounts.find((a) => a.driverKind === agyDriver);
          const softNoTargetObs = snap2.accounts.find((a) => a.slotId === "codex#1");
          assert.notInclude([...(agyObs?.skipReasons ?? [])], "quota_exhausted");
          assert.deepEqual(agyObs?.fiveHourWindow, { remainingPercent: 90, resetsAt });
          assert.notInclude([...(softNoTargetObs?.skipReasons ?? [])], "soft_threshold_handoff");

          // A reviewer-bound instance that still serves the primary model is NOT review_isolated
          // because primary routing can still fall back to it when the primary account exhausts.
          const sharedModelReviewer = makeProvider({
            id: "codex_review_obs",
            driver: codexDriver,
            models: [model, reviewModel],
            windows: [
              {
                id: "primary",
                label: "5h window",
                kind: "session",
                usedPercent: 15,
                windowDurationMins: 300,
                resetsAt,
              },
            ],
            profileId: "prof-review-shared",
          });
          yield* Ref.set(providersRef, [softAccount, sharedModelReviewer]);
          const snap3 = yield* router.getObservabilitySnapshot(NOW + 5_000);
          const sharedReviewerObs = snap3.accounts.find((a) => a.slotId === "codex#2");
          assert.notInclude([...(sharedReviewerObs?.skipReasons ?? [])], "review_isolated");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "aligns linked-hub 5h window, auto-failover/project disablement, and project default review fallback",
    () =>
      Effect.gen(function* () {
        const codexDriver = ProviderDriverKind.make("codex");
        const model = { slug: "gpt-6.2-sol", name: "Sol", isCustom: false, capabilities: null };
        const reviewModel = {
          slug: "gpt-5-review-only",
          name: "Review Only",
          isCustom: false,
          capabilities: null,
        };
        const resetsAt = iso(3 * 3_600_000);

        const softAccount = makeProvider({
          id: "codex_soft_scoped",
          driver: codexDriver,
          models: [model],
          windows: [
            {
              id: "primary",
              label: "5h window",
              kind: "session",
              usedPercent: 92,
              windowDurationMins: 300,
              resetsAt,
            },
          ],
          profileId: "prof-soft-scoped",
        });
        const healthyPeer = makeProvider({
          id: "codex_peer_scoped",
          driver: codexDriver,
          models: [model],
          windows: [
            {
              id: "primary",
              label: "5h window",
              kind: "session",
              usedPercent: 15,
              windowDurationMins: 300,
              resetsAt,
            },
          ],
          profileId: "prof-peer-scoped",
        });
        const reviewAccount = makeProvider({
          id: "codex_review_proj",
          driver: codexDriver,
          models: [reviewModel],
          windows: [
            {
              id: "primary",
              label: "5h window",
              kind: "session",
              usedPercent: 10,
              windowDurationMins: 300,
              resetsAt,
            },
          ],
          profileId: "prof-review-proj",
        });
        const linkedSourceId = UsageLimitSourceId.make("cpa-hub-obs");
        const linkedAccount: ServerProvider = makeProvider({
          id: "codex_linked_hub",
          driver: codexDriver,
          models: [model],
          quotaMode: "linked_source",
          linkedUsageSourceId: linkedSourceId,
          endpoint: "https://cpa-obs.test",
          profileId: "prof-linked-hub",
        });

        const hubSource: UsageLimitSourceSnapshot = {
          id: linkedSourceId,
          label: "CPA Hub",
          kind: "cliproxy",
          endpoint: "https://cpa-obs.test",
          checkedAt: iso(0),
          accounts: [
            {
              id: "hub-routable-exhausted",
              driver: codexDriver,
              models: [model.slug],
              usageLimits: {
                checkedAt: iso(0),
                windows: [
                  {
                    id: "primary",
                    label: "5h window",
                    kind: "session",
                    usedPercent: 100,
                    windowDurationMins: 300,
                    resetsAt,
                  },
                ],
              },
            },
            {
              id: "hub-unroutable-empty",
              driver: codexDriver,
              models: [],
              usageLimits: {
                checkedAt: iso(0),
                windows: [
                  {
                    id: "primary",
                    label: "5h window",
                    kind: "session",
                    usedPercent: 10,
                    windowDurationMins: 300,
                    resetsAt,
                  },
                ],
              },
            },
          ],
        };

        const providers = [softAccount, healthyPeer, reviewAccount, linkedAccount];
        const baseAdapters = Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed(providers.map((p) => p.instanceId)),
        });

        // 1. Linked hub ignores unroutable `models: []` account (10%) when computing 5h window,
        // and auto-failover disabled (orchestration off + autoResumeLimitedThreads false) suppresses handoff.
        const disabledFailoverLayer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(providers),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({
                current: Effect.succeed([hubSource]),
              }),
              ServerSettings.layerTest({
                autoResumeLimitedThreads: false,
                modelOrchestration: {
                  enabled: false,
                  primaryOrchestrator: null,
                  roleBindings: {},
                },
                providerInstances: {
                  [softAccount.instanceId]: {
                    driver: codexDriver,
                    enabled: true,
                    routingPriority: 1,
                  },
                  [healthyPeer.instanceId]: {
                    driver: codexDriver,
                    enabled: true,
                    routingPriority: 2,
                  },
                  [reviewAccount.instanceId]: {
                    driver: codexDriver,
                    enabled: true,
                    routingPriority: 3,
                  },
                  [linkedAccount.instanceId]: {
                    driver: codexDriver,
                    enabled: true,
                    routingPriority: 4,
                  },
                },
                projectSettingsOverrides: {},
              }),
              baseAdapters,
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          const snap = yield* router.getObservabilitySnapshot(NOW + 1_000);
          const linkedObs = snap.accounts.find((a) => a.slotId === "codex#4");
          const softObs = snap.accounts.find((a) => a.slotId === "codex#1");
          assert.includeMembers([...(linkedObs?.skipReasons ?? [])], ["quota_exhausted"]);
          assert.deepEqual(linkedObs?.fiveHourWindow, { remainingPercent: 0, resetsAt });
          // Same-model multi-account handoff is smart-default enabled even when both
          // autoResumeLimitedThreads and modelOrchestration.enabled are false.
          assert.includeMembers([...(softObs?.skipReasons ?? [])], ["soft_threshold_handoff"]);
        }).pipe(Effect.provide(disabledFailoverLayer));

        // 2. When all configured projects disable the sole peer (and global orchestration does not
        // reference the source), soft_threshold_handoff is suppressed; a project defaultModelSelection
        // using reviewModel prevents false review_isolated.
        const projectId = ProjectId.make("proj-scoped-obs");
        const projectScopedLayer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([softAccount, healthyPeer, reviewAccount]),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
              ServerSettings.layerTest({
                autoResumeLimitedThreads: true,
                modelOrchestration: {
                  enabled: true,
                  primaryOrchestrator: { instanceId: healthyPeer.instanceId, model: model.slug },
                  roleBindings: {
                    review: {
                      primary: { instanceId: reviewAccount.instanceId, model: reviewModel.slug },
                      fallbacks: [],
                    },
                  },
                },
                providerInstances: {
                  [softAccount.instanceId]: {
                    driver: codexDriver,
                    enabled: true,
                    routingPriority: 1,
                  },
                  [healthyPeer.instanceId]: {
                    driver: codexDriver,
                    enabled: true,
                    routingPriority: 2,
                  },
                  [reviewAccount.instanceId]: {
                    driver: codexDriver,
                    enabled: true,
                    routingPriority: 3,
                  },
                },
                projectSettingsOverrides: {
                  [projectId]: {
                    defaultModelSelection: {
                      instanceId: softAccount.instanceId,
                      model: model.slug,
                    },
                    providerInstances: {
                      [healthyPeer.instanceId]: { enabled: false },
                    },
                  },
                  [ProjectId.make("proj-uses-review-model")]: {
                    defaultModelSelection: {
                      instanceId: reviewAccount.instanceId,
                      model: reviewModel.slug,
                    },
                    providerInstances: {
                      [softAccount.instanceId]: { enabled: false },
                    },
                  },
                },
              }),
              baseAdapters,
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          const snap = yield* router.getObservabilitySnapshot(NOW + 1_000);
          const softObs = snap.accounts.find((a) => a.slotId === "codex#1");
          const reviewObs = snap.accounts.find((a) => a.slotId === "codex#3");
          assert.notInclude([...(softObs?.skipReasons ?? [])], "soft_threshold_handoff");
          assert.notInclude([...(reviewObs?.skipReasons ?? [])], "review_isolated");
        }).pipe(Effect.provide(projectScopedLayer));

        // 3. Multi-project: P1 disables healthyPeer, but P2 enables both softAccount and healthyPeer,
        // so softAccount must still report soft_threshold_handoff (P1 must not shadow P2).
        const multiProjectLayer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([softAccount, healthyPeer]),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
              ServerSettings.layerTest({
                autoResumeLimitedThreads: true,
                modelOrchestration: {
                  enabled: false,
                  primaryOrchestrator: null,
                  roleBindings: {},
                },
                providerInstances: {
                  [softAccount.instanceId]: {
                    driver: codexDriver,
                    enabled: true,
                    routingPriority: 1,
                  },
                  [healthyPeer.instanceId]: {
                    driver: codexDriver,
                    enabled: true,
                    routingPriority: 2,
                  },
                },
                projectSettingsOverrides: {
                  [projectId]: {
                    defaultModelSelection: {
                      instanceId: softAccount.instanceId,
                      model: model.slug,
                    },
                    providerInstances: {
                      [healthyPeer.instanceId]: { enabled: false },
                    },
                  },
                  [ProjectId.make("proj-enables-both")]: {
                    autoResumeLimitedThreads: "enabled",
                  },
                },
              }),
              baseAdapters,
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          const snap = yield* router.getObservabilitySnapshot(NOW + 1_000);
          const softObs = snap.accounts.find((a) => a.slotId === "codex#1");
          assert.includeMembers([...(softObs?.skipReasons ?? [])], ["soft_threshold_handoff"]);
        }).pipe(Effect.provide(multiProjectLayer));
      }),
  );

  it.effect(
    "resolves distinct account identities across Codex, Claude, and Antigravity pools and respects disallowedDrivers",
    () =>
      Effect.gen(function* () {
        const codexDriver = ProviderDriverKind.make("codex");
        const claudeDriver = ProviderDriverKind.make("claudeAgent");
        const agyDriver = ProviderDriverKind.make("antigravity");
        const resetIso = DateTime.formatIso(DateTime.makeUnsafe(NOW + 5 * 3_600_000));

        // 1. Empty/whitespace shadowHomePath must not collapse distinct instances onto `${driver}:home:`.
        const emptyShadowA = {
          ...makeProvider({
            id: "codex_empty_a",
            driver: codexDriver,
            models: [
              { slug: "gpt-6.2-sol", name: "GPT-6.2 Sol", isCustom: false, capabilities: null },
            ],
          }),
          runtimePaths: { homePath: "   ", shadowHomePath: "" },
        };
        const emptyShadowB = {
          ...makeProvider({
            id: "codex_empty_b",
            driver: codexDriver,
            models: [
              { slug: "gpt-6.2-sol", name: "GPT-6.2 Sol", isCustom: false, capabilities: null },
            ],
          }),
          runtimePaths: { homePath: "", shadowHomePath: "  " },
        };
        const idEmptyA = QuotaRoutingService.resolveProviderAccountIdentity(emptyShadowA, []);
        const idEmptyB = QuotaRoutingService.resolveProviderAccountIdentity(emptyShadowB, []);
        assert.notEqual(idEmptyA.key, idEmptyB.key);

        // 2. Distinct Antigravity accounts (antigravity, antigravity_a2, antigravity_agy3..6)
        // stay distinct across email / fingerprint / profileId, while same-email aliases collide.
        const agyAccounts = [
          makeProvider({
            id: "antigravity",
            driver: agyDriver,
            email: "acct1@example.com",
            models: [opusModel],
            windows: [
              { id: "3p-5h", kind: "session", label: "3P", usedPercent: 100, resetsAt: resetIso },
            ],
          }),
          makeProvider({
            id: "antigravity_a2",
            driver: agyDriver,
            email: "acct1@example.com",
            models: [opusModel],
            windows: [
              { id: "3p-5h", kind: "session", label: "3P", usedPercent: 10, resetsAt: resetIso },
            ],
          }),
          makeProvider({
            id: "antigravity_agy3",
            driver: agyDriver,
            fingerprint: "fp-agy3",
            models: [opusModel],
            windows: [
              { id: "3p-5h", kind: "session", label: "3P", usedPercent: 15, resetsAt: resetIso },
            ],
          }),
          makeProvider({
            id: "antigravity_agy4",
            driver: agyDriver,
            profileId: "agy-4-profile",
            models: [opusModel],
            windows: [
              { id: "3p-5h", kind: "session", label: "3P", usedPercent: 25, resetsAt: resetIso },
            ],
          }),
          makeProvider({
            id: "antigravity_agy5",
            driver: agyDriver,
            email: "acct5@example.com",
            models: [opusModel],
            windows: [
              { id: "3p-5h", kind: "session", label: "3P", usedPercent: 30, resetsAt: resetIso },
            ],
          }),
          makeProvider({
            id: "antigravity_agy6",
            driver: agyDriver,
            email: "acct6@example.com",
            models: [opusModel],
            windows: [
              { id: "3p-5h", kind: "session", label: "3P", usedPercent: 35, resetsAt: resetIso },
            ],
          }),
        ];
        const claudeA = makeProvider({
          id: "claudeAgent",
          driver: claudeDriver,
          email: "shared@example.com",
          workspaceId: "org-1",
          models: [opusModel],
          windows: [
            { id: "five_hour", kind: "session", label: "5h", usedPercent: 100, resetsAt: resetIso },
          ],
        });
        const claudeB = makeProvider({
          id: "claudeAgent_2",
          driver: claudeDriver,
          email: "shared@example.com",
          workspaceId: "org-2",
          models: [opusModel],
          windows: [
            { id: "five_hour", kind: "session", label: "5h", usedPercent: 20, resetsAt: resetIso },
          ],
        });

        // Same email + different workspaceId must remain distinct.
        assert.notEqual(
          QuotaRoutingService.resolveProviderAccountIdentity(claudeA, []).key,
          QuotaRoutingService.resolveProviderAccountIdentity(claudeB, []).key,
        );

        const allProviders = [...agyAccounts, claudeA, claudeB];
        const allIds = allProviders.map((p) => p.instanceId);
        const layer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(allProviders),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
              ServerSettings.layerTest({
                providerInstances: Object.fromEntries(
                  allProviders.map((p) => [p.instanceId, { driver: p.driver, enabled: true }]),
                ),
              }),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed(allIds),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          // 5 distinct Antigravity accounts (antigravity + antigravity_a2 share acct1@example.com) + 2 distinct Claude orgs.
          assert.isTrue(
            yield* router.hasSameModelMultiAccountPool({
              model: "claude-opus-5-5",
              projectId: null,
              driverKind: agyDriver,
            }),
          );
          assert.isTrue(
            yield* router.hasSameModelMultiAccountPool({
              model: "claude-opus-5-5",
              projectId: null,
              driverKind: claudeDriver,
            }),
          );
          // Only antigravity + its same-email alias antigravity_a2 do NOT form a multi-account pool.
          assert.isFalse(
            yield* router.hasSameModelMultiAccountPool({
              model: "claude-opus-5-5",
              projectId: null,
              providers: [agyAccounts[0]!, agyAccounts[1]!],
            }),
          );
          // excludeSameAccountAsInstanceId skips antigravity_a2 (same email) and picks antigravity_agy3..6.
          const routedAgy = yield* router.selectForModel({
            model: "claude-opus-5-5",
            driverKind: agyDriver,
            projectId: null,
            excludeInstanceIds: new Set([ProviderInstanceId.make("antigravity")]),
            excludeSameAccountAsInstanceId: ProviderInstanceId.make("antigravity"),
            nowMs: NOW,
          });
          assert.isTrue(Option.isSome(routedAgy));
          if (Option.isSome(routedAgy)) {
            assert.notEqual(
              routedAgy.value.modelSelection.instanceId,
              ProviderInstanceId.make("antigravity_a2"),
            );
            assert.equal(
              routedAgy.value.modelSelection.instanceId,
              ProviderInstanceId.make("antigravity_agy3"),
            );
          }
          // disallowedDrivers blocks antigravity completely, leaving only claudeAgent_2.
          const routedFiltered = yield* router.selectForModel({
            model: "claude-opus-5-5",
            projectId: null,
            disallowedDrivers: [agyDriver],
            nowMs: NOW,
          });
          assert.isTrue(Option.isSome(routedFiltered));
          if (Option.isSome(routedFiltered)) {
            assert.equal(
              routedFiltered.value.modelSelection.instanceId,
              ProviderInstanceId.make("claudeAgent_2"),
            );
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "assessPreTurnSwitch triggers proactive_near_limit_handoff at >=90% used with >=20% headroom gain and stays sticky otherwise",
    () =>
      Effect.gen(function* () {
        const resetIso = DateTime.formatIso(DateTime.makeUnsafe(NOW + 5 * 3_600_000));
        const makePoolLayer = (usedA: number, usedB: number) => {
          const pA = makeProvider({
            id: "claudeAgent",
            driver: claudeDriver,
            email: "acct-a@example.com",
            models: [opusModel],
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "5h",
                usedPercent: usedA,
                resetsAt: resetIso,
              },
            ],
          });
          const pB = makeProvider({
            id: "claudeAgent_2",
            driver: claudeDriver,
            email: "acct-b@example.com",
            models: [opusModel],
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "5h",
                usedPercent: usedB,
                resetsAt: resetIso,
              },
            ],
          });
          return QuotaRoutingService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ProviderRegistry.ProviderRegistry)({
                  getProviders: Effect.succeed([pA, pB]),
                }),
                Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
                ServerSettings.layerTest({
                  providerInstances: {
                    [pA.instanceId]: { driver: claudeDriver, enabled: true },
                    [pB.instanceId]: { driver: claudeDriver, enabled: true },
                  },
                }),
                Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                  list: () => Effect.succeed([pA.instanceId, pB.instanceId]),
                }),
              ),
            ),
          );
        };

        // 1. 90% used (10% left) vs 60% used (40% left, +30% >= 20%) -> proactive handoff
        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          const decision = yield* router.assessPreTurnSwitch({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
            sourceDriver: claudeDriver,
            projectId: null,
            nowMs: NOW,
          });
          assert.equal(decision.kind, "switch");
          if (decision.kind === "switch") {
            assert.equal(decision.reason, "proactive_near_limit_handoff");
            assert.equal(
              decision.selection.modelSelection.instanceId,
              ProviderInstanceId.make("claudeAgent_2"),
            );
            assert.equal(decision.currentRemainingPercent, 10);
            assert.equal(decision.targetRemainingPercent, 40);
          }
        }).pipe(Effect.provide(makePoolLayer(90, 60)));

        // 2. 80% used (20% left) vs 0% used (100% left) -> stays sticky (< 90% threshold)
        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          const decision = yield* router.assessPreTurnSwitch({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
            sourceDriver: claudeDriver,
            projectId: null,
            nowMs: NOW,
          });
          assert.equal(decision.kind, "stay");
        }).pipe(Effect.provide(makePoolLayer(80, 0)));

        // 3. 92% used (8% left) vs 80% used (20% left, +12% < 20% hysteresis) -> stays sticky
        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          const decision = yield* router.assessPreTurnSwitch({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
            sourceDriver: claudeDriver,
            projectId: null,
            nowMs: NOW,
          });
          assert.equal(decision.kind, "stay");
        }).pipe(Effect.provide(makePoolLayer(92, 80)));

        // 4. Whole pool low headroom (95% vs 88%) -> does not blindly switch
        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          const decision = yield* router.assessPreTurnSwitch({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
            sourceDriver: claudeDriver,
            projectId: null,
            nowMs: NOW,
          });
          assert.equal(decision.kind, "stay");
        }).pipe(Effect.provide(makePoolLayer(95, 88)));
      }),
  );

  it("treats only agy's model pools as separate limits", () => {
    const shares = QuotaRoutingService.sharesQuotaBucket;
    assert.isFalse(shares(agyDriver, "claude-opus-5-5", "gemini-4-neon"));
    assert.isTrue(shares(agyDriver, "gemini-helium", "gemini-4-neon"));
    assert.isTrue(shares(claudeDriver, "claude-fable-5-2", "claude-sonnet-5-6"));
  });

  describe("accounts with different model tiers", () => {
    const tiered = (slug: string, costTier: "low" | "high"): ServerProvider["models"][number] => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: { costTier },
    });
    const flash = tiered("gemini-helium", "low");
    const strong = tiered("gemini-4-neon", "high");
    const account = (
      id: string,
      models: ServerProvider["models"],
      usedPercent: number,
      checkedAtOffsetHours = 0,
      resetsInHours = 5,
    ) =>
      makeProvider({
        id,
        driver: agyDriver,
        email: `${id}@example.com`,
        models,
        checkedAtOffsetHours,
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "5h",
            usedPercent,
            resetsAt: iso(resetsInHours),
          },
        ],
      });
    const withRouter = <A, E>(
      providers: Ref.Ref<ReadonlyArray<ServerProvider>>,
      use: (router: QuotaRoutingService.QuotaRoutingService["Service"]) => Effect.Effect<A, E>,
      refreshUsageLimits: (id?: ProviderInstanceId) => Effect.Effect<void> = () => Effect.void,
    ) =>
      Effect.gen(function* () {
        const ids = (yield* Ref.get(providers)).map(({ instanceId }) => instanceId);
        return yield* Effect.flatMap(QuotaRoutingService.QuotaRoutingService, use).pipe(
          Effect.provide(
            QuotaRoutingService.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.mock(ProviderRegistry.ProviderRegistry)({
                    getProviders: Ref.get(providers),
                    refreshUsageLimits,
                  }),
                  Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
                  ServerSettings.layerTest({
                    providerInstances: Object.fromEntries(
                      ids.map((id) => [id, { driver: agyDriver, enabled: true }]),
                    ),
                  }),
                  Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                    list: () => Effect.succeed(ids),
                  }),
                ),
              ),
            ),
          ),
        );
      });

    it.effect("spends Flash-only accounts on Flash work before accounts with stronger models", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const pick = (
          model: string,
          flashOnlyUsedPercent: number,
          [strongResetHours, flashResetHours] = [5, 5],
        ) =>
          Effect.gen(function* () {
            const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>([
              account("agy_strong", [flash, strong], 5, 0, strongResetHours),
              account("agy_flash", [flash], flashOnlyUsedPercent, 0, flashResetHours),
            ]);
            const picked = yield* withRouter(providers, (router) =>
              router.selectForModel({ model, projectId, nowMs: NOW }),
            );
            return String(Option.getOrThrow(picked).modelSelection.instanceId);
          });
        assert.equal(yield* pick(flash.slug, 50), "agy_flash");
        assert.equal(yield* pick(flash.slug, 100), "agy_strong");
        assert.equal(yield* pick(strong.slug, 50), "agy_strong");
        // Both reset soon, and the stronger account resets first.
        assert.equal(yield* pick(flash.slug, 50, [0.5, 1]), "agy_flash");
      }),
    );

    it.effect("waits for a slow usage read instead of choosing from the stale one", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          account("agy_a", [flash], 5, -1),
          account("agy_b", [flash], 50),
        ]);
        const picked = yield* withRouter(
          providers,
          (router) =>
            Effect.gen(function* () {
              const selection = yield* router
                .selectForModel({ model: flash.slug, projectId, nowMs: NOW })
                .pipe(Effect.forkChild({ startImmediately: true }));
              yield* TestClock.adjust("5 seconds");
              yield* TestClock.adjust("5 seconds");
              return yield* Fiber.join(selection);
            }),
          () =>
            Effect.sleep("5 seconds").pipe(
              Effect.andThen(
                Ref.set(providers, [account("agy_a", [flash], 5), account("agy_b", [flash], 50)]),
              ),
            ),
        );
        assert.equal(String(Option.getOrThrow(picked).modelSelection.instanceId), "agy_a");
      }),
    );
  });

  it.effect("nextRouteAtMs reports the earliest other account or fallback model", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const session = (id: string, usedPercent: number, resetHours: number) => ({
        id,
        kind: "session" as const,
        label: "5h",
        usedPercent,
        resetsAt: iso(resetHours),
      });
      const bound = makeProvider({
        id: "claudeAgent",
        driver: claudeDriver,
        email: "a@example.com",
        models: [opusModel],
        windows: [session("five_hour", 100, 1)],
      });
      const sibling = makeProvider({
        id: "claudeAgent_2",
        driver: claudeDriver,
        email: "b@example.com",
        models: [opusModel],
        windows: [session("five_hour", 100, 3)],
      });
      const gemini = (usedPercent: number) =>
        makeProvider({
          id: "antigravity",
          driver: agyDriver,
          email: "c@example.com",
          models: [geminiModel],
          windows: [session("gemini-5h", usedPercent, 2)],
        });
      const nextAt = (
        providers: ReadonlyArray<ServerProvider>,
        fallbackModels: ReadonlyArray<string>,
        busyTurns = 0,
      ) =>
        Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          for (let turn = 0; turn < busyTurns; turn += 1) {
            yield* router.registerActiveTurn({
              instanceId: ProviderInstanceId.make("antigravity"),
              runId: `busy:${turn}`,
            });
          }
          return yield* router.nextRouteAtMs({
            excludeInstanceId: bound.instanceId,
            model: opusModel.slug,
            fallbackModels,
            projectId: null,
            allowBalanceRelay: false,
          });
        }).pipe(
          Effect.provide(
            QuotaRoutingService.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.mock(ProviderRegistry.ProviderRegistry)({
                    getProviders: Effect.succeed(providers),
                  }),
                  Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
                  ServerSettings.layerTest({
                    providerInstances: Object.fromEntries(
                      providers.map(({ instanceId, driver }) => [
                        instanceId,
                        { driver, enabled: true },
                      ]),
                    ),
                  }),
                  Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                    list: () => Effect.succeed(providers.map(({ instanceId }) => instanceId)),
                  }),
                ),
              ),
            ),
          ),
        );
      const hour = 3_600_000;
      // The bound account's own reset (1h) is not an alternative.
      assert.equal(yield* nextAt([bound, sibling], []), NOW + 3 * hour);
      assert.equal(
        yield* nextAt([bound, sibling, gemini(100)], [geminiModel.slug]),
        NOW + 2 * hour,
      );
      assert.equal(yield* nextAt([bound, sibling, gemini(10)], [geminiModel.slug]), NOW);
      assert.equal(yield* nextAt([bound, sibling, gemini(10)], []), NOW + 3 * hour);
      assert.isNull(yield* nextAt([bound], []));
      // Another sign-in to the limited account is not another route.
      const alias = { ...sibling, auth: bound.auth };
      assert.isNull(yield* nextAt([bound, alias], []));
      // An account too busy for even one extra turn is not open now, so look again at the next change.
      const busy = yield* nextAt([bound, sibling, gemini(10)], [geminiModel.slug], 3);
      assert.equal(busy, NOW + hour);
    }),
  );

  it.effect(
    "spreads concurrent new-thread selections across healthy same-model accounts instead of piling onto one account",
    () =>
      Effect.gen(function* () {
        const resetIso = DateTime.formatIso(DateTime.makeUnsafe(NOW + 5 * 3_600_000));
        const providers = [
          makeProvider({
            id: "antigravity",
            driver: agyDriver,
            email: "pool-1@example.com",
            models: [opusModel],
            windows: [
              { id: "3p-5h", kind: "session", label: "3P", usedPercent: 15, resetsAt: resetIso },
            ],
          }),
          makeProvider({
            id: "antigravity_agy3",
            driver: agyDriver,
            email: "pool-2@example.com",
            models: [opusModel],
            windows: [
              { id: "3p-5h", kind: "session", label: "3P", usedPercent: 20, resetsAt: resetIso },
            ],
          }),
          makeProvider({
            id: "antigravity_agy4",
            driver: agyDriver,
            email: "pool-3@example.com",
            models: [opusModel],
            windows: [
              { id: "3p-5h", kind: "session", label: "3P", usedPercent: 22, resetsAt: resetIso },
            ],
          }),
        ];
        const allIds = providers.map((p) => p.instanceId);
        const layer = QuotaRoutingService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(providers),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
              ServerSettings.layerTest({
                providerInstances: Object.fromEntries(
                  providers.map((p) => [p.instanceId, { driver: p.driver, enabled: true }]),
                ),
              }),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed(allIds),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const router = yield* QuotaRoutingService.QuotaRoutingService;
          const picks = yield* Effect.all(
            [
              router.selectForModel({
                model: "claude-opus-5-5",
                driverKind: agyDriver,
                projectId: null,
                nowMs: NOW,
              }),
              router.selectForModel({
                model: "claude-opus-5-5",
                driverKind: agyDriver,
                projectId: null,
                nowMs: NOW,
              }),
              router.selectForModel({
                model: "claude-opus-5-5",
                driverKind: agyDriver,
                projectId: null,
                nowMs: NOW,
              }),
            ],
            { concurrency: "unbounded" },
          );
          const pickedIds = picks.flatMap((p) =>
            Option.isSome(p) ? [p.value.modelSelection.instanceId] : [],
          );
          assert.equal(pickedIds.length, 3);
          assert.equal(new Set(pickedIds).size, 3);
        }).pipe(Effect.provide(layer));
      }),
  );
});
