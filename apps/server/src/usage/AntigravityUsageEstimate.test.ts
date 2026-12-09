import { expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfigMap,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as AntigravityUsageEstimate from "./AntigravityUsageEstimate.ts";
import {
  estimateAntigravityUsage,
  type AntigravityQuotaObservation,
} from "./antigravityUsageEstimateMath.ts";

const hour = 3_600_000;
const model = "gemini-3.8-flash";
const instanceId = ProviderInstanceId.make("test-agy");
const policy = (
  mode: "local_estimate" | "provider_reported" | "off",
  enabled = true,
): ProviderInstanceConfigMap => ({
  [instanceId]: { driver: ProviderDriverKind.make("antigravity"), quotaMode: mode, enabled },
});

const success = (at: number, tokens: number): AntigravityQuotaObservation => ({
  startedAt: at - 1_000,
  observedAt: at,
  outcome: "success",
  calls: 1,
  tokens,
  complete: true,
  retryAt: null,
  retrySource: null,
});

const blocked = (at: number, retryAt: number | null = null): AntigravityQuotaObservation => ({
  ...success(at, 0),
  outcome: "exhausted",
  calls: 0,
  retryAt,
  retrySource: retryAt === null ? null : "absolute",
});

const calibration = [
  blocked(4 * hour, 6 * hour),
  blocked(5 * hour, 6 * hour),
  success(6.05 * hour, 400),
  success(7 * hour, 600),
  blocked(11 * hour, 12 * hour),
  success(12.05 * hour, 500),
  success(14 * hour, 700),
  blocked(15 * hour, 18 * hour),
  success(18.05 * hour, 300),
  success(19 * hour, 500),
  blocked(21 * hour, 24 * hour),
  success(24.05 * hour, 500),
] as const;

it("correlates blocked attempts and learns a median with threshold uncertainty after three cycles", () => {
  const cold = estimateAntigravityUsage(calibration.slice(0, 2), model, 5 * hour);
  expect(cold).toMatchObject({
    state: "calibrating",
    calibrationCycles: 0,
    reset: { kind: "direct", retryAfterAt: "1970-01-01T06:00:00.000Z" },
  });
  const inFlight = {
    ...success(5.5 * hour, 150),
    startedAt: 4.95 * hour,
  };
  const initial = [...calibration.slice(0, 2), inFlight, ...calibration.slice(2, -2)];
  expect(estimateAntigravityUsage(initial, model, 20 * hour)).toMatchObject({
    state: "calibrating",
    calibrationCycles: 2,
  });
  expect(estimateAntigravityUsage(calibration.slice(0, -1), model, 22 * hour)).toMatchObject({
    state: "exhausted",
    calibrationCycles: 3,
    localTokens: 800,
    usedPercent: 80,
    reset: { kind: "direct", retryAfterAt: "1970-01-02T00:00:00.000Z" },
  });
  expect(estimateAntigravityUsage(calibration, model, 25 * hour)).toMatchObject({
    state: "estimated",
    calibrationCycles: 3,
    localTokens: 500,
    localCalls: 1,
    usedPercent: 50,
    minPercent: 28,
    maxPercent: 63,
    confidence: "medium",
    reset: { kind: "estimated", estimatedResetAt: "1970-01-02T06:00:00.000Z" },
  });
});

it("keeps reset unknown with only retry delays or an indistinguishable rolling wait", () => {
  const retryOnly = {
    ...blocked(hour, hour * 2),
    outcome: "transient" as const,
    retrySource: "relative" as const,
  };
  expect(estimateAntigravityUsage([retryOnly], model, hour)).toMatchObject({
    state: "calibrating",
    reset: { kind: "direct" },
  });
  expect(
    estimateAntigravityUsage([retryOnly, success(hour * 2, 300)], model, hour * 2),
  ).toMatchObject({
    state: "calibrating",
    localTokens: 300,
    calibrationCycles: 0,
    reset: { kind: "unknown" },
  });
  const equallySpaced = calibration.map((sample) =>
    sample.outcome !== "exhausted"
      ? sample
      : {
          ...sample,
          observedAt: sample.retryAt! - hour,
          startedAt: sample.retryAt! - hour - 1_000,
        },
  );
  expect(estimateAntigravityUsage(equallySpaced, model, 25 * hour).reset).toEqual({
    kind: "unknown",
  });
});

it("uses a separate call calibration when recent normalized token coverage is partial", () => {
  const incomplete = [...calibration.slice(0, -1), { ...calibration.at(-1)!, complete: false }];
  expect(estimateAntigravityUsage(incomplete, model, 25 * hour)).toMatchObject({
    state: "estimated",
    confidence: "low",
    calibrationCycles: 3,
    localTokens: 500,
    localCalls: 1,
    usedPercent: 50,
    minPercent: 33,
    maxPercent: 50,
  });
  expect(estimateAntigravityUsage(calibration, "", 25 * hour)).toMatchObject({
    state: "calibrating",
    calibrationCycles: 0,
  });
});

it.effect(
  "deduplicates revised turn totals, survives restart, and clears the epoch on account and mode changes",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const useEstimate = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provide(AntigravityUsageEstimate.layer));
      const previousGeneration = yield* useEstimate(
        Effect.gen(function* () {
          const estimate = yield* AntigravityUsageEstimate.AntigravityUsageEstimate;
          yield* estimate.configure(policy("off"));
          expect(yield* estimate.begin(instanceId)).toBeUndefined();
          yield* estimate.configure(policy("local_estimate", false));
          expect(yield* estimate.read(instanceId)).toBeUndefined();
          yield* estimate.configure(policy("local_estimate"));
          const generation = (yield* estimate.begin(instanceId))!;
          const turn = { ...success(hour, 500), instanceId, generation, attemptId: "turn", model };
          yield* estimate.record({ ...turn, complete: false, tokens: 100 });
          yield* estimate.record({ ...turn, model: `${model}-high` });
          yield* estimate.record({ ...turn, complete: false, tokens: 700 });
          yield* estimate.record(turn);
          expect(yield* estimate.read(instanceId)).toMatchObject({
            state: "calibrating",
            modelFamily: model,
            localTokens: 500,
            localCalls: 1,
          });
          return generation;
        }),
      );
      yield* useEstimate(
        Effect.gen(function* () {
          const estimate = yield* AntigravityUsageEstimate.AntigravityUsageEstimate;
          yield* estimate.configure(policy("local_estimate"));
          expect(yield* estimate.begin(instanceId)).toBe(previousGeneration);
          expect(yield* estimate.read(instanceId)).toMatchObject({
            localTokens: 500,
            localCalls: 1,
          });
          yield* estimate.resetAccount(instanceId);
          const generation = (yield* estimate.begin(instanceId))!;
          expect(generation).not.toBe(previousGeneration);
          const turn = { ...success(2 * hour, 600), instanceId, attemptId: "turn", model };
          yield* estimate.record({ ...turn, generation: previousGeneration });
          expect(yield* estimate.read(instanceId)).toMatchObject({ localTokens: 0, localCalls: 0 });
          yield* estimate.record({ ...turn, generation });
          expect(yield* estimate.read(instanceId)).toMatchObject({
            localTokens: 600,
            localCalls: 1,
          });
          yield* estimate.configure(policy("provider_reported"));
          yield* estimate.configure(policy("local_estimate"));
          yield* estimate.record({ ...turn, generation });
          expect(yield* estimate.read(instanceId)).toMatchObject({ localTokens: 0, localCalls: 0 });
        }),
      );
      expect(yield* sql`SELECT 1 FROM antigravity_quota_observations`).toEqual([]);
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);
