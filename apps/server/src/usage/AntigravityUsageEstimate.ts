import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  type ProviderInstanceConfigMap,
  type ServerProviderUsageEstimate,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import {
  estimateAntigravityUsage,
  calibrateAntigravityUsage,
  type AntigravityUsageCalibration,
  type AntigravityQuotaObservation,
  type AntigravityQuotaOutcome,
  type AntigravityRetrySource,
} from "./antigravityUsageEstimateMath.ts";

const MAX_OBSERVATIONS_PER_INSTANCE = 2048;
const MAX_RETRY_DELAY = 7 * 86_400_000;
const OBSERVATION_RETENTION = 90 * 86_400_000;

interface ObservationRow {
  readonly instance_id: ProviderInstanceId;
  readonly account_generation: string;
  readonly attempt_id: string;
  readonly model_family: string;
  readonly started_at: number;
  readonly observed_at: number;
  readonly tokens: number;
  readonly calls: number;
  readonly complete: number;
  readonly outcome: AntigravityQuotaOutcome;
  readonly retry_at: number | null;
  readonly retry_source: AntigravityRetrySource | null;
}

const toObservation = (row: ObservationRow): AntigravityQuotaObservation => ({
  startedAt: row.started_at,
  observedAt: row.observed_at,
  tokens: row.tokens,
  calls: row.calls,
  complete: row.complete === 1,
  outcome: row.outcome,
  retryAt: row.retry_at,
  retrySource: row.retry_source,
});

interface GenerationState {
  readonly id: string;
  readonly estimate: ServerProviderUsageEstimate;
  readonly calibration?: AntigravityUsageCalibration;
}

export class AntigravityUsageEstimate extends Context.Service<
  AntigravityUsageEstimate,
  {
    readonly configure: (configMap: ProviderInstanceConfigMap) => Effect.Effect<void>;
    readonly begin: (instanceId: ProviderInstanceId) => Effect.Effect<string | undefined>;
    readonly read: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ServerProviderUsageEstimate | undefined>;
    readonly readCalibration: (
      instanceId: ProviderInstanceId,
      model: string,
    ) => Effect.Effect<AntigravityUsageCalibration | undefined>;
    readonly resetAccount: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
    readonly record: (
      input: AntigravityQuotaObservation & {
        readonly instanceId: ProviderInstanceId;
        readonly generation: string;
        readonly attemptId: string;
        readonly model: string | undefined;
      },
    ) => Effect.Effect<void>;
    readonly changes: Stream.Stream<ProviderInstanceId>;
  }
>()("t3/usage/AntigravityUsageEstimate") {}

export function resolveAntigravityUsageModelFamily(model: string | undefined): string {
  const family = model
    ?.trim()
    .toLowerCase()
    .replace(/-\d{8}$|-(?:low|medium|high|max)$/, "");
  return family !== undefined &&
    /^[a-z0-9][a-z0-9_.-]{0,119}$/.test(family) &&
    family !== ANTIGRAVITY_DEFAULT_MODEL &&
    family !== "auto" &&
    family !== "default"
    ? family
    : "";
}

const count = (value: number) =>
  Number.isFinite(value) ? Math.max(0, Math.min(1e12, Math.trunc(value))) : 0;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const newGeneration = (now: number) =>
    random.uuidV4().pipe(
      Effect.map((id): GenerationState => ({
        id,
        estimate: estimateAntigravityUsage([], "", now),
      })),
    );
  const lock = yield* Semaphore.make(1);
  const generations = yield* Ref.make(new Map<ProviderInstanceId, GenerationState>());
  const pending = yield* PubSub.sliding<ProviderInstanceId>(128);
  yield* Effect.addFinalizer(() => PubSub.shutdown(pending));
  let hydrated = false;

  const load = Effect.fn("AntigravityUsageEstimate.load")(function* (
    instanceId: ProviderInstanceId,
    now: number,
  ) {
    const [latest] = yield* sql<ObservationRow>`
      SELECT * FROM antigravity_quota_observations
      WHERE instance_id = ${instanceId}
      ORDER BY observed_at DESC, attempt_id DESC LIMIT 1
    `;
    if (latest === undefined) return yield* newGeneration(now);
    const rows = yield* sql<ObservationRow>`
      SELECT * FROM antigravity_quota_observations
      WHERE instance_id = ${instanceId} AND model_family = ${latest.model_family}
        AND account_generation = ${latest.account_generation}
        AND observed_at >= ${now - OBSERVATION_RETENTION}
      ORDER BY observed_at, attempt_id
    `;
    return {
      id: latest.account_generation,
      ...calibrateAntigravityUsage(rows.map(toObservation), latest.model_family, now),
    };
  });

  const configure = Effect.fn("AntigravityUsageEstimate.configure")(
    function* (configMap: ProviderInstanceConfigMap) {
      const configured = new Set(
        Object.entries(configMap).flatMap(([id, instance]) =>
          instance.driver === "antigravity" &&
          instance.quotaMode === "local_estimate" &&
          resolveProviderInstanceEnabled(instance)
            ? [ProviderInstanceId.make(id)]
            : [],
        ),
      );
      const states = yield* Ref.get(generations);
      const stored = hydrated
        ? []
        : yield* sql<{ readonly instance_id: ProviderInstanceId }>`
        SELECT DISTINCT instance_id FROM antigravity_quota_observations
      `;
      const removed = new Set([...states.keys(), ...stored.map((row) => row.instance_id)]);
      for (const instanceId of configured) removed.delete(instanceId);
      for (const instanceId of removed) {
        states.delete(instanceId);
        yield* PubSub.publish(pending, instanceId);
      }
      for (const instanceId of removed) {
        yield* sql`DELETE FROM antigravity_quota_observations WHERE instance_id = ${instanceId}`.pipe(
          Effect.catch(() =>
            Effect.logWarning("Could not remove disabled Antigravity local usage observations."),
          ),
        );
      }
      const now = yield* Clock.currentTimeMillis;
      for (const instanceId of configured) {
        if (states.has(instanceId)) continue;
        states.set(instanceId, hydrated ? yield* newGeneration(now) : yield* load(instanceId, now));
        yield* PubSub.publish(pending, instanceId);
      }
      hydrated = true;
    },
    (effect) =>
      lock
        .withPermit(effect)
        .pipe(
          Effect.catch(() =>
            Effect.logWarning("Could not configure Antigravity local usage observations."),
          ),
        ),
  );

  const resetAccount = Effect.fn("AntigravityUsageEstimate.resetAccount")(
    function* (instanceId: ProviderInstanceId) {
      const states = yield* Ref.get(generations);
      if (!states.has(instanceId)) return;
      const now = yield* Clock.currentTimeMillis;
      states.set(instanceId, yield* newGeneration(now));
      yield* PubSub.publish(pending, instanceId);
      yield* sql`DELETE FROM antigravity_quota_observations WHERE instance_id = ${instanceId}`;
    },
    (effect) =>
      lock
        .withPermit(effect)
        .pipe(
          Effect.catch(() =>
            Effect.logWarning("Could not clear Antigravity local usage observations."),
          ),
        ),
  );

  const record = Effect.fn("AntigravityUsageEstimate.record")(
    function* (input: Parameters<AntigravityUsageEstimate["Service"]["record"]>[0]) {
      const { instanceId, generation, attemptId, startedAt, observedAt, outcome } = input;
      const states = yield* Ref.get(generations);
      if (
        states.get(instanceId)?.id !== generation ||
        attemptId.length > 160 ||
        !Number.isSafeInteger(startedAt) ||
        !Number.isSafeInteger(observedAt) ||
        startedAt > observedAt ||
        startedAt < 0 ||
        observedAt > 8.64e15
      )
        return;
      const family = resolveAntigravityUsageModelFamily(input.model);
      const tokens = count(input.tokens);
      const calls = count(input.calls);
      const complete = Number(input.complete);
      const retryAt =
        input.retryAt !== null &&
        Number.isSafeInteger(input.retryAt) &&
        input.retryAt > observedAt &&
        input.retryAt - observedAt <= MAX_RETRY_DELAY
          ? input.retryAt
          : null;
      const retrySource = retryAt === null ? null : input.retrySource;
      const now = yield* Clock.currentTimeMillis;
      const updated = yield* sql.withTransaction(
        Effect.gen(function* () {
          const changed = yield* sql<{ readonly attempt_id: string }>`
          INSERT INTO antigravity_quota_observations (
            instance_id, account_generation, attempt_id, model_family, started_at, observed_at,
            tokens, calls, complete, outcome, retry_at, retry_source
          ) VALUES (
            ${instanceId}, ${generation}, ${attemptId}, ${family}, ${startedAt}, ${observedAt},
            ${tokens}, ${calls}, ${complete}, ${outcome}, ${retryAt}, ${retrySource}
          ) ON CONFLICT (instance_id, account_generation, attempt_id, model_family) DO UPDATE SET
            tokens = CASE WHEN excluded.complete > complete THEN excluded.tokens
              WHEN excluded.complete = complete THEN max(tokens, excluded.tokens) ELSE tokens END,
            calls = max(calls, excluded.calls),
            complete = max(complete, excluded.complete),
            outcome = CASE WHEN outcome = 'ambiguous' THEN excluded.outcome ELSE outcome END,
            retry_at = CASE WHEN retry_source = 'absolute' THEN retry_at ELSE coalesce(excluded.retry_at, retry_at) END,
            retry_source = CASE WHEN retry_source = 'absolute' THEN retry_source ELSE coalesce(excluded.retry_source, retry_source) END
          WHERE (excluded.complete > complete OR (excluded.complete = complete AND excluded.tokens > tokens))
            OR excluded.calls > calls OR (outcome = 'ambiguous' AND excluded.outcome <> 'ambiguous')
            OR (excluded.retry_at IS NOT NULL AND (retry_at IS NULL OR (retry_source = 'relative' AND excluded.retry_source = 'absolute')))
          RETURNING attempt_id
        `;
          if (changed.length === 0) return undefined;
          yield* sql`
          DELETE FROM antigravity_quota_observations
          WHERE instance_id = ${instanceId} AND (
            account_generation <> ${generation} OR observed_at < ${now - OBSERVATION_RETENTION} OR rowid IN (
            SELECT rowid FROM antigravity_quota_observations WHERE instance_id = ${instanceId}
              AND account_generation = ${generation}
            ORDER BY observed_at DESC, attempt_id DESC LIMIT -1 OFFSET ${MAX_OBSERVATIONS_PER_INSTANCE}
          ))
        `;
          return yield* load(instanceId, now);
        }),
      );
      if (updated === undefined) return;
      states.set(instanceId, updated);
      yield* PubSub.publish(pending, instanceId);
    },
    (effect) =>
      lock
        .withPermit(effect)
        .pipe(
          Effect.catch(() =>
            Effect.logWarning("Could not save an Antigravity local usage observation."),
          ),
        ),
  );

  return AntigravityUsageEstimate.of({
    configure,
    begin: Effect.fn("AntigravityUsageEstimate.begin")(function* (instanceId: ProviderInstanceId) {
      return (yield* Ref.get(generations)).get(instanceId)?.id;
    }),
    read: Effect.fn("AntigravityUsageEstimate.read")(function* (instanceId: ProviderInstanceId) {
      const estimate = (yield* Ref.get(generations)).get(instanceId)?.estimate;
      if (estimate === undefined || estimate.reset.kind === "unknown") return estimate;
      const at =
        estimate.reset.kind === "direct"
          ? estimate.reset.retryAfterAt
          : estimate.reset.estimatedResetAt;
      return Date.parse(at) > (yield* Clock.currentTimeMillis)
        ? estimate
        : { ...estimate, reset: { kind: "unknown" } };
    }),
    readCalibration: Effect.fn("AntigravityUsageEstimate.readCalibration")(function* (
      instanceId: ProviderInstanceId,
      model: string,
    ) {
      const state = (yield* Ref.get(generations)).get(instanceId);
      const family = resolveAntigravityUsageModelFamily(model);
      return family && state?.estimate.modelFamily === family ? state.calibration : undefined;
    }),
    resetAccount,
    record,
    changes: Stream.fromPubSub(pending),
  });
});

export const layer = Layer.effect(AntigravityUsageEstimate, make).pipe(
  Layer.provide(SecureRandom.layerWebCrypto),
);
