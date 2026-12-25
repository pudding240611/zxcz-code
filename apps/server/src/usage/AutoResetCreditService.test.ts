import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitSourceId,
  type ProviderConsumeResetCreditOutcome,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AutoResetCreditService from "./AutoResetCreditService.ts";
import * as QuotaRoutingService from "./QuotaRoutingService.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const iso = (offsetHours: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(NOW + offsetHours * 3_600_000));

const codexDriver = ProviderDriverKind.make("codex");
const claudeDriver = ProviderDriverKind.make("claudeAgent");

describe("evaluateAutoResetCandidate", () => {
  it("triggers Trigger A at 100% on sweep (>=6h remaining), suppresses partial usage, and honors failure threshold", () => {
    const baseLimits = (usedPercent: number, resetHours: number): ServerProviderUsageLimits => ({
      checkedAt: iso(0),
      windows: [
        {
          id: "secondary",
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          resetsAt: iso(resetHours),
        },
      ],
      resetCredits: { availableCount: 1, nextCreditId: "c1", nextExpiresAt: iso(72) },
    });
    assert.equal(
      AutoResetCreditService.evaluateAutoResetCandidate({
        limits: baseLimits(100, 6),
        driver: codexDriver,
        nowMs: NOW,
      })?.trigger,
      "high_utilization",
    );
    // Sweep must not burn remaining weekly quota at 92%–99%.
    assert.isNull(
      AutoResetCreditService.evaluateAutoResetCandidate({
        limits: baseLimits(93, 48),
        driver: codexDriver,
        nowMs: NOW,
      }),
    );
    assert.isNull(
      AutoResetCreditService.evaluateAutoResetCandidate({
        limits: baseLimits(99, 48),
        driver: codexDriver,
        nowMs: NOW,
      }),
    );
    // Failure path tolerates slight upstream rounding (e.g. 98%–99%) after live refresh.
    assert.equal(
      AutoResetCreditService.evaluateAutoResetCandidate({
        limits: baseLimits(98, 24),
        driver: codexDriver,
        nowMs: NOW,
        minUsedPercent: 98,
      })?.trigger,
      "high_utilization",
    );
    assert.isNull(
      AutoResetCreditService.evaluateAutoResetCandidate({
        limits: baseLimits(95, 24),
        driver: codexDriver,
        nowMs: NOW,
        minUsedPercent: 98,
      }),
    );
    assert.isNull(
      AutoResetCreditService.evaluateAutoResetCandidate({
        limits: baseLimits(100, 5.5),
        driver: codexDriver,
        nowMs: NOW,
      }),
    );
    assert.isNull(
      AutoResetCreditService.evaluateAutoResetCandidate({
        limits: baseLimits(25, 48),
        driver: codexDriver,
        nowMs: NOW,
      }),
    );
    assert.isNull(
      AutoResetCreditService.evaluateAutoResetCandidate({
        limits: baseLimits(100, 48),
        driver: codexDriver,
        nowMs: NOW,
        minCheckedAtMs: NOW + 1,
      }),
    );
  });

  it("triggers Trigger B within 3h of expiry only when used > 0% and natural reset is after expiry", () => {
    const limits = (
      usedPercent: number,
      resetHours: number,
      expiryHours: number,
    ): ServerProviderUsageLimits => ({
      checkedAt: iso(0),
      windows: [
        {
          id: "secondary",
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          resetsAt: iso(resetHours),
        },
      ],
      resetCredits: { availableCount: 1, nextCreditId: "c1", nextExpiresAt: iso(expiryHours) },
    });
    assert.equal(
      AutoResetCreditService.evaluateAutoResetCandidate({
        limits: limits(10, 10, 2.5),
        driver: codexDriver,
        nowMs: NOW,
      })?.trigger,
      "pre_expiry",
    );
    assert.isNull(
      AutoResetCreditService.evaluateAutoResetCandidate({
        limits: limits(0, 10, 2.5),
        driver: codexDriver,
        nowMs: NOW,
      }),
    );
    assert.isNull(
      AutoResetCreditService.evaluateAutoResetCandidate({
        limits: limits(30, 2, 2.5),
        driver: codexDriver,
        nowMs: NOW,
      }),
    );
  });

  it("matches Claude scoped credits by windowIds and skips options without windowIds", () => {
    const limits: ServerProviderUsageLimits = {
      checkedAt: iso(0),
      windows: [
        { id: "five_hour", kind: "session", label: "Session", usedPercent: 100, resetsAt: iso(8) },
        {
          id: "seven_day_fable",
          kind: "weekly",
          label: "Weekly · Fable",
          usedPercent: 5,
          resetsAt: iso(120),
        },
      ],
      resetCredits: {
        availableCount: 2,
        nextCreditId: "fable-card",
        options: [
          {
            creditId: "fable-card",
            label: "Fable reset",
            description: "Fable",
            availableCount: 1,
            windowIds: ["seven_day_fable"],
          },
          {
            creditId: "missing-ids",
            label: "Unknown",
            description: "Unknown",
            availableCount: 1,
          },
        ],
      },
    };
    assert.isNull(
      AutoResetCreditService.evaluateAutoResetCandidate({
        limits,
        driver: claudeDriver,
        nowMs: NOW,
      }),
    );
    const matched = AutoResetCreditService.evaluateAutoResetCandidate({
      limits: {
        ...limits,
        resetCredits: {
          availableCount: 2,
          nextCreditId: "session-card",
          options: [
            ...limits.resetCredits!.options!,
            {
              creditId: "session-card",
              label: "5-hour reset",
              description: "Session",
              availableCount: 1,
              windowIds: ["five_hour"],
            },
          ],
        },
      },
      driver: claudeDriver,
      nowMs: NOW,
    });
    assert.equal(matched?.creditId, "session-card");
  });
});

describe("AutoResetCreditService deduplication, warning handling, and backoff", () => {
  it.effect(
    "deduplicates native and CPA seats by account, prefers CPA, respects opt-in, and skips cooldown clearing on warning",
    () =>
      Effect.gen(function* () {
        const sourceId = UsageLimitSourceId.make("cpa-codex");
        const instanceId = ProviderInstanceId.make("codex_native");
        const nativeCalls = yield* Ref.make(0);
        const sourceCalls = yield* Ref.make(0);
        const cleared = yield* Ref.make(0);

        const sharedLimits: ServerProviderUsageLimits = {
          checkedAt: iso(0),
          windows: [
            {
              id: "secondary",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 100,
              resetsAt: iso(24),
            },
          ],
          credentialFingerprint: "fp-same-account",
          resetCredits: { availableCount: 1, nextCreditId: "card-1", nextExpiresAt: iso(48) },
        };
        const providers: ReadonlyArray<ServerProvider> = [
          {
            instanceId,
            driver: codexDriver,
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready",
            auth: { status: "authenticated", email: "dev@example.com", workspaceId: "ws-1" },
            checkedAt: iso(0),
            models: [],
            slashCommands: [],
            skills: [],
            usageLimits: sharedLimits,
          },
        ];
        const sources: ReadonlyArray<UsageLimitSourceSnapshot> = [
          {
            id: sourceId,
            kind: "cliproxy",
            label: "CPA",
            endpoint: "https://cpa.test",
            checkedAt: iso(0),
            accounts: [
              {
                id: "seat-1.json",
                driver: codexDriver,
                email: "dev@example.com",
                workspaceId: "ws-1",
                usageLimits: sharedLimits,
              },
            ],
          },
        ];

        const makeLayer = (autoNative: boolean, autoSource: boolean, warning?: string) =>
          AutoResetCreditService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ProviderRegistry.ProviderRegistry)({
                  getProviders: Effect.succeed(providers),
                  refreshUsageLimits: () => Effect.void,
                }),
                Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                  getInstance: (id) =>
                    Effect.succeed(
                      id === instanceId
                        ? ({
                            instanceId,
                            enabled: true,
                            consumeResetCredit: () =>
                              Ref.update(nativeCalls, (n) => n + 1).pipe(
                                Effect.as("reset" as ProviderConsumeResetCreditOutcome),
                              ),
                          } as never)
                        : undefined,
                    ),
                }),
                Layer.mock(UsageLimitSources.UsageLimitSources)({
                  current: Effect.succeed(sources),
                  refreshSource: () => Effect.void,
                  consumeResetCredit: () =>
                    Ref.update(sourceCalls, (n) => n + 1).pipe(
                      Effect.as({
                        outcome: "reset" as const,
                        ...(warning === undefined ? {} : { warning }),
                      }),
                    ),
                }),
                Layer.mock(QuotaRoutingService.QuotaRoutingService)({
                  clearCooldown: () => Ref.update(cleared, (n) => n + 1),
                }),
                ServerSettings.layerTest({
                  providerInstances: {
                    [instanceId]: {
                      driver: codexDriver,
                      autoRedeemResetCredits: autoNative,
                    },
                  },
                  usageLimitSources: {
                    [sourceId]: {
                      kind: "cliproxy",
                      url: "https://cpa.test",
                      managementKey: "k",
                      enabled: true,
                      autoRedeemResetCredits: autoSource,
                    },
                  },
                }),
              ),
            ),
          );

        // Opt-in disabled -> zero redemptions.
        const offCount = yield* AutoResetCreditService.AutoResetCreditService.pipe(
          Effect.flatMap((svc) => svc.evaluateAll()),
          Effect.provide(makeLayer(false, false)),
        );
        assert.equal(offCount, 0);
        assert.equal(yield* Ref.get(nativeCalls), 0);
        assert.equal(yield* Ref.get(sourceCalls), 0);

        // Both opted in -> prefers CPA once, and warning prevents premature cooldown clearing.
        const onCount = yield* AutoResetCreditService.AutoResetCreditService.pipe(
          Effect.flatMap((svc) => svc.evaluateAll()),
          Effect.provide(makeLayer(true, true, "hub cooldown not cleared")),
        );
        assert.equal(onCount, 1);
        assert.equal(yield* Ref.get(sourceCalls), 1);
        assert.equal(yield* Ref.get(nativeCalls), 0);
        assert.equal(yield* Ref.get(cleared), 0);
      }),
  );

  it.effect(
    "supports CPA options-only creditId fallback and aborts redemption when opt-in is revoked during refresh",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("codex_local");
        const sourceId = UsageLimitSourceId.make("cpa_codex");
        const codexDriver = ProviderDriverKind.make("codex");
        const capturedCreditIds: Array<string> = [];
        const nativeCalls = yield* Ref.make(0);
        const optionsOnlySources: ReadonlyArray<UsageLimitSourceSnapshot> = [
          {
            id: sourceId,
            kind: "cliproxy",
            label: "CPA",
            endpoint: "https://cpa.test",
            checkedAt: iso(0),
            accounts: [
              {
                id: "seat-options.json",
                driver: codexDriver,
                email: "dev@example.com",
                workspaceId: "ws-1",
                usageLimits: {
                  checkedAt: iso(0),
                  windows: [
                    {
                      id: "secondary",
                      kind: "weekly",
                      label: "Weekly",
                      usedPercent: 100,
                      resetsAt: iso(24),
                    },
                  ],
                  resetCredits: {
                    availableCount: 1,
                    options: [
                      {
                        creditId: "opt-card-1",
                        label: "Card 1",
                        description: "Full reset",
                        availableCount: 1,
                        windowIds: ["*"],
                      },
                    ],
                  },
                },
              },
            ],
          },
        ];
        const optionsLayer = AutoResetCreditService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([]),
                refreshUsageLimits: () => Effect.void,
              }),
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                getInstance: () => Effect.undefined,
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({
                current: Effect.succeed(optionsOnlySources),
                refreshSource: () => Effect.void,
                consumeResetCredit: (input) =>
                  Effect.sync(() => {
                    capturedCreditIds.push(input.creditId);
                    return { outcome: "reset" as const };
                  }),
              }),
              Layer.mock(QuotaRoutingService.QuotaRoutingService)({
                clearCooldown: () => Effect.void,
              }),
              ServerSettings.layerTest({
                usageLimitSources: {
                  [sourceId]: {
                    kind: "cliproxy",
                    url: "https://cpa.test",
                    managementKey: "k",
                    enabled: true,
                    autoRedeemResetCredits: true,
                  },
                },
              }),
            ),
          ),
        );
        const count = yield* AutoResetCreditService.AutoResetCreditService.pipe(
          Effect.flatMap((svc) => svc.evaluateAll()),
          Effect.provide(optionsLayer),
        );
        assert.equal(count, 1);
        assert.deepEqual(capturedCreditIds, ["opt-card-1"]);

        const optIn = yield* Ref.make(true);
        const revocationLayer = AutoResetCreditService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([
                  {
                    instanceId,
                    driver: codexDriver,
                    enabled: true,
                    installed: true,
                    version: "1.0.0",
                    status: "ready",
                    auth: { status: "authenticated", email: "dev@example.com" },
                    checkedAt: iso(0),
                    models: [],
                    slashCommands: [],
                    skills: [],
                    usageLimits: {
                      checkedAt: iso(0),
                      windows: [
                        {
                          id: "secondary",
                          kind: "weekly",
                          label: "Weekly",
                          usedPercent: 98,
                          resetsAt: iso(24),
                        },
                      ],
                      resetCredits: { availableCount: 1, nextCreditId: "card-revoke" },
                    },
                  },
                ]),
                refreshUsageLimits: () => Ref.set(optIn, false),
              }),
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                getInstance: () =>
                  Effect.succeed({
                    instanceId,
                    enabled: true,
                    consumeResetCredit: () =>
                      Ref.update(nativeCalls, (n) => n + 1).pipe(Effect.as("reset" as const)),
                  } as never),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({
                current: Effect.succeed([]),
              }),
              Layer.mock(QuotaRoutingService.QuotaRoutingService)({
                clearCooldown: () => Effect.void,
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Ref.get(optIn).pipe(
                  Effect.map(
                    (enabled) =>
                      ({
                        providerInstances: {
                          [instanceId]: {
                            driver: codexDriver,
                            enabled: true,
                            autoRedeemResetCredits: enabled,
                          },
                        },
                        usageLimitSources: {},
                      }) as never,
                  ),
                ),
              }),
            ),
          ),
        );
        const revokedResult = yield* AutoResetCreditService.AutoResetCreditService.pipe(
          Effect.flatMap((svc) => svc.tryRedeemForFailure({ instanceId, failedAtMs: NOW - 1_000 })),
          Effect.provide(revocationLayer),
        );
        assert.deepEqual(revokedResult, { redeemed: false, quotaCleared: false });
        assert.equal(yield* Ref.get(nativeCalls), 0);
      }),
  );

  it.effect(
    "does not redeem at 98% during sweep but redeems at 98% on real limit failure (and skips 93% failure)",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("codex_failure_threshold");
        const makeLayer = (usedPercent: number, callsRef: Ref.Ref<number>) =>
          AutoResetCreditService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ProviderRegistry.ProviderRegistry)({
                  getProviders: Effect.succeed([
                    {
                      instanceId,
                      driver: codexDriver,
                      enabled: true,
                      installed: true,
                      version: "1.0.0",
                      status: "ready",
                      auth: { status: "authenticated", email: "exhaust@example.com" },
                      checkedAt: iso(0),
                      models: [],
                      slashCommands: [],
                      skills: [],
                      usageLimits: {
                        checkedAt: iso(0),
                        windows: [
                          {
                            id: "secondary",
                            kind: "weekly",
                            label: "Weekly",
                            usedPercent,
                            resetsAt: iso(24),
                          },
                        ],
                        resetCredits: {
                          availableCount: 1,
                          nextCreditId: "card-exhaust",
                          nextExpiresAt: iso(48),
                        },
                      },
                    },
                  ]),
                  refreshUsageLimits: () => Effect.void,
                }),
                Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                  getInstance: () =>
                    Effect.succeed({
                      instanceId,
                      enabled: true,
                      consumeResetCredit: () =>
                        Ref.update(callsRef, (n) => n + 1).pipe(Effect.as("reset" as const)),
                    } as never),
                }),
                Layer.mock(UsageLimitSources.UsageLimitSources)({
                  current: Effect.succeed([]),
                }),
                Layer.mock(QuotaRoutingService.QuotaRoutingService)({
                  clearCooldown: () => Effect.void,
                }),
                ServerSettings.layerTest({
                  providerInstances: {
                    [instanceId]: {
                      driver: codexDriver,
                      autoRedeemResetCredits: true,
                    },
                  },
                }),
              ),
            ),
          );

        const calls98 = yield* Ref.make(0);
        const [sweep98, failure98] = yield* AutoResetCreditService.AutoResetCreditService.pipe(
          Effect.flatMap((svc) =>
            Effect.all([
              svc.evaluateAll(),
              svc.tryRedeemForFailure({ instanceId, failedAtMs: NOW - 1_000 }),
            ]),
          ),
          Effect.provide(makeLayer(98, calls98)),
        );
        assert.equal(sweep98, 0);
        assert.equal(failure98.redeemed, true);
        assert.equal(yield* Ref.get(calls98), 1);

        const calls93 = yield* Ref.make(0);
        const failure93 = yield* AutoResetCreditService.AutoResetCreditService.pipe(
          Effect.flatMap((svc) => svc.tryRedeemForFailure({ instanceId, failedAtMs: NOW - 1_000 })),
          Effect.provide(makeLayer(93, calls93)),
        );
        assert.equal(failure93.redeemed, false);
        assert.equal(yield* Ref.get(calls93), 0);
      }),
  );

  it.effect("skips balance_relay instances even when autoRedeemResetCredits is enabled", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("relay-codex");
      const provider = {
        instanceId,
        driver: codexDriver,
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready" as const,
        auth: { status: "authenticated" as const, email: "relay@example.com" },
        checkedAt: iso(0),
        models: [],
        slashCommands: [],
        skills: [],
        usageLimits: {
          checkedAt: iso(0),
          windows: [
            {
              id: "secondary",
              kind: "weekly" as const,
              label: "Weekly",
              usedPercent: 98,
              resetsAt: iso(24),
            },
          ],
          resetCredits: { availableCount: 1, nextCreditId: "card-relay" },
        },
      };
      const settings = {
        providerInstances: {
          [instanceId]: {
            driver: codexDriver,
            enabled: true,
            billingKind: "balance_relay" as const,
            autoRedeemResetCredits: true,
          },
        },
        usageLimitSources: {},
      } as never;

      const nativeCalls = yield* Ref.make(0);
      const refreshCalls = yield* Ref.make(0);
      const layer = AutoResetCreditService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([provider]),
              refreshUsageLimits: () => Ref.update(refreshCalls, (n) => n + 1),
            }),
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              getInstance: () =>
                Effect.succeed({
                  instanceId,
                  enabled: true,
                  consumeResetCredit: () =>
                    Ref.update(nativeCalls, (n) => n + 1).pipe(Effect.as("reset" as const)),
                } as never),
            }),
            Layer.mock(UsageLimitSources.UsageLimitSources)({
              current: Effect.succeed([]),
            }),
            Layer.mock(QuotaRoutingService.QuotaRoutingService)({
              clearCooldown: () => Effect.void,
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed(settings),
            }),
          ),
        ),
      );

      const [redeemedCount, failureResult] =
        yield* AutoResetCreditService.AutoResetCreditService.pipe(
          Effect.flatMap((svc) =>
            Effect.all([
              svc.evaluateAll(),
              svc.tryRedeemForFailure({ instanceId, failedAtMs: NOW - 1_000 }),
            ]),
          ),
          Effect.provide(layer),
        );
      assert.equal(redeemedCount, 0);
      assert.deepEqual(failureResult, { redeemed: false, quotaCleared: false });
      assert.equal(yield* Ref.get(refreshCalls), 0);
      assert.equal(yield* Ref.get(nativeCalls), 0);
    }),
  );

  it("applies nothingToReset 30m backoff with 5m floor and +10% usage early re-check", () => {
    const match: AutoResetCreditService.AutoResetEvaluationMatch = {
      trigger: "high_utilization",
      creditId: "c1",
      creditKey: "c1",
      creditSignature: "c1:1",
      maxUsedPercent: 92,
    };
    const entry: AutoResetCreditService.AutoResetCreditBackoffEntry = {
      kind: "nothingToReset",
      recordedAtMs: NOW,
      floorUntilMs: NOW + 5 * 60_000,
      backoffUntilMs: NOW + 30 * 60_000,
      observedMaxUsedPercent: 92,
      creditSignature: "c1:1",
      consecutiveFailures: 0,
    };
    // Inside 5m floor -> blocked even at 100%.
    assert.isTrue(
      AutoResetCreditService.isAutoResetBackoffActive(
        entry,
        { ...match, maxUsedPercent: 100 },
        NOW,
        NOW + 4 * 60_000,
      ),
    );
    // Past 5m floor without +10% jump -> still blocked.
    assert.isTrue(
      AutoResetCreditService.isAutoResetBackoffActive(
        entry,
        { ...match, maxUsedPercent: 96 },
        NOW,
        NOW + 10 * 60_000,
      ),
    );
    // Past 5m floor at 100% -> early re-check allowed.
    assert.isFalse(
      AutoResetCreditService.isAutoResetBackoffActive(
        entry,
        { ...match, maxUsedPercent: 100 },
        NOW,
        NOW + 10 * 60_000,
      ),
    );
    // Past 30m backoff -> allowed.
    assert.isFalse(
      AutoResetCreditService.isAutoResetBackoffActive(entry, match, NOW, NOW + 31 * 60_000),
    );
  });

  it.effect(
    "redeems all 100%-exhausted CPA accounts with available credits while skipping 92%-99% accounts >3h before expiry",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const sourceId = UsageLimitSourceId.make("cpa-pool");
        const redeemedAccounts: Array<{ readonly accountId: string; readonly creditId: string }> =
          [];
        const makeCpaAccount = (
          id: string,
          usedPercent: number,
          creditId: string,
          expiryHours: number,
        ) => ({
          id,
          driver: codexDriver,
          email: `${id}@example.test`,
          workspaceId: `ws-${id}`,
          usageLimits: {
            checkedAt: iso(0),
            windows: [
              {
                id: "secondary",
                kind: "weekly" as const,
                label: "Weekly",
                usedPercent,
                resetsAt: iso(60),
              },
            ],
            resetCredits: {
              availableCount: 1,
              nextCreditId: creditId,
              nextExpiresAt: iso(expiryHours),
            },
          },
        });

        const snapshot: UsageLimitSourceSnapshot = {
          id: sourceId,
          kind: "cliproxy",
          label: "CPA Pool",
          endpoint: "https://cpa.example.test",
          checkedAt: iso(0),
          accounts: [
            makeCpaAccount("acct-exhausted-1", 100, "cred-1", 8),
            makeCpaAccount("acct-exhausted-2", 100, "cred-2", 8),
            makeCpaAccount("acct-exhausted-3", 100, "cred-3", 8),
            makeCpaAccount("acct-partial-92", 92, "cred-4", 8),
            makeCpaAccount("acct-partial-99", 99, "cred-5", 8),
          ],
        };

        const settings = {
          providerInstances: {},
          usageLimitSources: {
            [sourceId]: {
              kind: "cliproxy" as const,
              url: "https://cpa.example.test",
              enabled: true,
              autoRedeemResetCredits: true,
            },
          },
        };

        const layer = AutoResetCreditService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([]),
              }),
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                getInstance: () => Effect.undefined,
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({
                current: Effect.succeed([snapshot]),
                consumeResetCredit: (input) =>
                  Effect.sync(() => {
                    redeemedAccounts.push({
                      accountId: input.accountId,
                      creditId: input.creditId,
                    });
                    return { outcome: "reset" as const };
                  }),
              }),
              Layer.mock(QuotaRoutingService.QuotaRoutingService)({
                clearCooldown: () => Effect.void,
              }),
              ServerSettings.layerTest(settings),
            ),
          ),
        );

        const redeemedCount = yield* AutoResetCreditService.AutoResetCreditService.pipe(
          Effect.flatMap((svc) => svc.evaluateAll()),
          Effect.provide(layer),
        );
        assert.equal(redeemedCount, 3);
        assert.deepEqual(redeemedAccounts, [
          { accountId: "acct-exhausted-1", creditId: "cred-1" },
          { accountId: "acct-exhausted-2", creditId: "cred-2" },
          { accountId: "acct-exhausted-3", creditId: "cred-3" },
        ]);
      }),
  );

  it.effect(
    "tryRedeemForFailure resolves URL-matched CPA source when linkedUsageSourceId is unset",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const sourceId = UsageLimitSourceId.make("cpa-url-matched");
        const instanceId = ProviderInstanceId.make("codex-cpa-auto");
        const refreshedSources: UsageLimitSourceId[] = [];
        const redeemed: Array<{
          readonly sourceId: UsageLimitSourceId;
          readonly accountId: string;
        }> = [];

        const provider: ServerProvider = {
          instanceId,
          driver: codexDriver,
          label: "Codex CPA",
          enabled: true,
          installed: true,
          version: "1.0.0",
          quotaMode: "linked_source",
          auth: {
            status: "authenticated",
            endpoint: "https://cpa-auto.example.test/v1",
          },
          models: [],
        } as never;

        const snapshot: UsageLimitSourceSnapshot = {
          id: sourceId,
          kind: "cliproxy",
          label: "CPA Auto",
          endpoint: "https://cpa-auto.example.test",
          checkedAt: iso(0),
          accounts: [
            {
              id: "acct-auto-1",
              driver: codexDriver,
              email: "auto-1@example.test",
              usageLimits: {
                checkedAt: iso(0),
                windows: [
                  {
                    id: "secondary",
                    kind: "weekly",
                    label: "Weekly",
                    usedPercent: 100,
                    resetsAt: iso(60),
                  },
                ],
                resetCredits: {
                  availableCount: 1,
                  nextCreditId: "cred-auto-1",
                  nextExpiresAt: iso(8),
                },
              },
            },
          ],
        };

        const layer = AutoResetCreditService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([provider]),
              }),
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                getInstance: () => Effect.undefined,
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({
                current: Effect.succeed([snapshot]),
                refreshSource: (id) =>
                  Effect.sync(() => {
                    refreshedSources.push(id);
                  }),
                consumeResetCredit: (input) =>
                  Effect.sync(() => {
                    redeemed.push({ sourceId: input.sourceId, accountId: input.accountId });
                    return { outcome: "reset" as const };
                  }),
              }),
              Layer.mock(QuotaRoutingService.QuotaRoutingService)({
                clearCooldown: () => Effect.void,
              }),
              ServerSettings.layerTest({
                providerInstances: {
                  [instanceId]: {
                    driver: codexDriver,
                    enabled: true,
                  },
                },
                usageLimitSources: {
                  [sourceId]: {
                    kind: "cliproxy",
                    url: "https://cpa-auto.example.test",
                    enabled: true,
                    autoRedeemResetCredits: true,
                  },
                },
              }),
            ),
          ),
        );

        const result = yield* AutoResetCreditService.AutoResetCreditService.pipe(
          Effect.flatMap((svc) => svc.tryRedeemForFailure({ instanceId, failedAtMs: NOW - 1_000 })),
          Effect.provide(layer),
        );
        assert.deepEqual(result, { redeemed: true, outcome: "reset", quotaCleared: true });
        assert.deepEqual(refreshedSources, [sourceId]);
        assert.deepEqual(redeemed, [{ sourceId, accountId: "acct-auto-1" }]);
      }),
  );
});
