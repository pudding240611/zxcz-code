import { expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as AntigravityUsageEstimate from "./AntigravityUsageEstimate.ts";
import * as QuotaEffortLearner from "./QuotaEffortLearner.ts";

const instanceId = ProviderInstanceId.make("codex");
const model = "gpt-6-astra";
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const providerAt = (now: number, usedPercent = 85): ServerProvider => ({
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: iso(now),
  models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  usageLimits: {
    checkedAt: iso(now),
    windows: [
      {
        id: "primary",
        kind: "session",
        label: "5h",
        usedPercent,
        resetsAt: iso(15 * 60_000),
        windowDurationMins: 300,
      },
    ],
  },
});

const learnerLayer = (
  snapshot?: Effect.Effect<ServerProvider>,
  readCalibration: AntigravityUsageEstimate.AntigravityUsageEstimate["Service"]["readCalibration"] = () =>
    Effect.undefined,
) => {
  const instance = snapshot
    ? ({ snapshot: { getSnapshot: snapshot } } as ProviderInstance)
    : undefined;
  return QuotaEffortLearner.layer.pipe(
    Layer.provide(
      Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        getInstance: () => Effect.succeed(instance),
      }),
    ),
    Layer.provide(
      Layer.mock(AntigravityUsageEstimate.AntigravityUsageEstimate)({ readCalibration }),
    ),
    Layer.provideMerge(Sqlite.layerMemory),
  );
};

it.effect(
  "persists, deduplicates, and learns from recent observations for this instance and model",
  () =>
    Effect.gen(function* () {
      const learner = yield* QuotaEffortLearner.QuotaEffortLearner;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* Clock.currentTimeMillis;
      const input = {
        provider: providerAt(now),
        model,
        role: "general",
        supportedEfforts: ["low", "medium", "high", "xhigh"],
      } as const;
      expect(yield* learner.recommendEffort(input)).toBe("xhigh");
      const sample = {
        id: "run",
        instanceId,
        driver: "codex",
        model,
        role: "review",
        effort: "xhigh",
        tokensUsed: 1000,
        durationMs: 10_000,
        outcome: "success",
        observedAt: now,
        sessionQuotaDeltaPct: 20,
        weeklyQuotaDeltaPct: null,
      } as const;
      yield* learner.recordObservation(sample);
      yield* learner.recordObservation({ ...sample, sessionQuotaDeltaPct: 1 });
      yield* learner.recordObservation({ ...sample, id: "different-model", model: "gpt-6.1-sol" });
      expect(
        yield* sql`
      SELECT id, task_role, session_quota_delta_pct FROM model_quota_effort_observations ORDER BY id DESC
    `,
      ).toEqual([
        { id: "run", task_role: "review", session_quota_delta_pct: 20 },
        { id: "different-model", task_role: "review", session_quota_delta_pct: 20 },
      ]);
      expect(yield* learner.recommendEffort(input)).toBe("high");

      yield* TestClock.adjust("31 days");
      yield* learner.recordObservation({
        ...sample,
        id: "new",
        observedAt: yield* Clock.currentTimeMillis,
      });
      expect(yield* sql`SELECT id FROM model_quota_effort_observations`).toEqual([{ id: "new" }]);
    }).pipe(Effect.provide(learnerLayer())),
);

it.effect(
  "attributes quota changes to an isolated run with fresh readings within the same reset",
  () => {
    let provider = providerAt(0, 25);
    return Effect.gen(function* () {
      const learner = yield* QuotaEffortLearner.QuotaEffortLearner;
      const sql = yield* SqlClient.SqlClient;
      const start = {
        driver: "codex",
        modelSelection: { instanceId, model, options: [{ id: "reasoningEffort", value: "high" }] },
        role: "design",
      } as const;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const complete = yield* learner.observeRun({ ...start, id: "solo" });
          yield* TestClock.adjust("1 minute");
          provider = providerAt(yield* Clock.currentTimeMillis, 29);
          yield* complete!({
            outcome: "success",
            tokensUsed: 123,
            observedAt: yield* Clock.currentTimeMillis,
          });
        }),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const first = yield* learner.observeRun({ ...start, id: "first" });
          const second = yield* learner.observeRun({ ...start, id: "second" });
          yield* TestClock.adjust("1 minute");
          provider = providerAt(yield* Clock.currentTimeMillis, 40);
          yield* first!({
            outcome: "failed",
            tokensUsed: 0,
            observedAt: yield* Clock.currentTimeMillis,
          });
          yield* second!({
            outcome: "success",
            tokensUsed: 456,
            observedAt: yield* Clock.currentTimeMillis,
          });
        }),
      );
      expect(
        yield* sql`
      SELECT id, duration_ms, tokens_used, session_quota_delta_pct
      FROM model_quota_effort_observations ORDER BY id
    `,
      ).toEqual([
        { id: "first", duration_ms: 60_000, tokens_used: 0, session_quota_delta_pct: null },
        { id: "second", duration_ms: 60_000, tokens_used: 456, session_quota_delta_pct: null },
        { id: "solo", duration_ms: 60_000, tokens_used: 123, session_quota_delta_pct: 4 },
      ]);
    }).pipe(Effect.provide(learnerLayer(Effect.sync(() => provider))));
  },
);

it.effect("uses calibrated Antigravity token capacity only for the matching model family", () =>
  Effect.gen(function* () {
    const learner = yield* QuotaEffortLearner.QuotaEffortLearner;
    const now = yield* Clock.currentTimeMillis;
    const model = "gemini-4-argon";
    const provider: ServerProvider = {
      ...providerAt(now),
      driver: ProviderDriverKind.make("antigravity"),
      quotaMode: "local_estimate",
      usageEstimate: {
        scope: "environment_local",
        state: "estimated",
        usedPercent: 85,
        maxPercent: 87,
        confidence: "medium",
        localTokens: 85_000,
        localCalls: 14,
        calibrationCycles: 3,
        modelFamily: model,
        reset: { kind: "estimated", estimatedResetAt: iso(now + 15 * 60_000) },
        updatedAt: iso(now),
      },
    };
    const input = {
      provider,
      model,
      role: "implementation",
      supportedEfforts: ["medium", "high", "max"],
    } as const;
    expect(yield* learner.recommendEffort(input)).toBe("max");
    yield* learner.recordObservation({
      id: "expensive-run",
      instanceId,
      driver: "antigravity",
      model,
      role: "implementation",
      effort: "max",
      tokensUsed: 15_000,
      durationMs: 10_000,
      outcome: "success",
      observedAt: now,
      sessionQuotaDeltaPct: null,
      weeklyQuotaDeltaPct: null,
    });
    expect(yield* learner.recommendEffort(input)).toBe("high");
    expect(yield* learner.recommendEffort({ ...input, model: "gemini-4-carbon" })).toBeUndefined();
  }).pipe(
    Effect.provide(
      learnerLayer(undefined, () =>
        Effect.succeed({ windowDurationMs: 5 * 3_600_000, medianTokensToExhaustion: 100_000 }),
      ),
    ),
  ),
);

it.effect("applies adaptive effort on unconfigured runs while preserving explicit effort", () =>
  Effect.gen(function* () {
    const learner = yield* QuotaEffortLearner.QuotaEffortLearner;
    const adapted = yield* learner.applyAutoEffort({
      driver: ProviderDriverKind.make("codex"),
      modelSelection: { instanceId, model },
      role: "general",
    });
    expect(adapted.options).toEqual([{ id: "reasoningEffort", value: "xhigh" }]);

    const explicit = yield* learner.applyAutoEffort({
      driver: ProviderDriverKind.make("codex"),
      modelSelection: { instanceId, model, options: [{ id: "reasoningEffort", value: "low" }] },
      role: "general",
    });
    expect(explicit.options).toEqual([{ id: "reasoningEffort", value: "low" }]);
  }).pipe(
    Effect.provide(
      learnerLayer(
        Effect.succeed({
          ...providerAt(0),
          models: [
            {
              slug: model,
              name: model,
              isCustom: false,
              capabilities: {
                reasoningEffortLevels: [],
                supportsFastMode: false,
                supportsThinkingToggle: false,
                contextWindowTokens: null,
                promptInjectedEffortLevels: [],
                optionDescriptors: [
                  {
                    id: "reasoningEffort",
                    type: "select",
                    label: "Reasoning",
                    options: [
                      { id: "low", label: "Low" },
                      { id: "high", label: "High" },
                      { id: "xhigh", label: "XHigh" },
                    ],
                  },
                ],
              },
            },
          ],
        }),
      ),
    ),
  ),
);

it.effect("uses the driver recent covering index for hourly turn velocity reads", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const plan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN
        SELECT count(*) AS turns FROM model_quota_effort_observations
        WHERE instance_id = 'codex' AND driver = 'codex' AND observed_at > 0`,
    )).map((row) => row.detail);
    expect(
      plan.some((line) => line.includes("model_quota_effort_observations_driver_recent")),
    ).toBe(true);
  }).pipe(Effect.provide(learnerLayer())),
);
