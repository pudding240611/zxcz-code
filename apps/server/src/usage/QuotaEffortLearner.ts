import type {
  ModelOrchestrationTaskRole,
  ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderOptionDescriptor,
  SelectProviderOptionDescriptor,
  ServerProvider,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { codexModelFamily, getProviderOptionCurrentValue } from "@t3tools/shared/model";
import { antigravityUsageWindowMatchesModel } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as AntigravityUsageEstimate from "./AntigravityUsageEstimate.ts";
import {
  HOUR_MS,
  SESSION_HOURS,
  antigravityCapacityPrior,
  isPacingDriver,
  isPacingEffort,
  paceQuotaEffort,
  type PacingDriver,
  type PacingEffort,
  type PacingObservation,
  type PacingOutcome,
  type PacingWindow,
} from "./quotaEffortPacingMath.ts";

const MAX_AGE_MS = 30 * 24 * HOUR_MS;
const MAX_OBSERVATIONS = 8192;
const RECENT_MODEL_OBSERVATIONS = 80;
const SNAPSHOT_MAX_AGE_MS = 15 * 60_000;

interface ModelQuotaObservation extends PacingObservation {
  readonly id: string;
  readonly instanceId: ProviderInstanceId;
  readonly driver: PacingDriver;
  readonly model: string;
  readonly role: ModelOrchestrationTaskRole;
  readonly tokensUsed: number;
  readonly durationMs: number;
}

interface ObservationRow {
  readonly effort: PacingEffort;
  readonly outcome: PacingOutcome;
  readonly task_role: ModelOrchestrationTaskRole;
  readonly tokens_used: number;
  readonly session_quota_delta_pct: number | null;
  readonly weekly_quota_delta_pct: number | null;
  readonly observed_at: number;
}

interface RunObservation {
  readonly outcome: PacingOutcome;
  readonly tokensUsed: number;
  readonly observedAt: number;
  readonly model?: string | undefined;
}

interface RunInput {
  readonly id: string;
  readonly driver: PacingDriver;
  readonly modelSelection: ModelSelection;
  readonly role: ModelOrchestrationTaskRole;
}

export class QuotaEffortLearner extends Context.Service<
  QuotaEffortLearner,
  {
    readonly recommendEffort: (input: {
      readonly provider: ServerProvider;
      readonly model: string;
      readonly role: ModelOrchestrationTaskRole;
      readonly supportedEfforts: ReadonlyArray<string>;
    }) => Effect.Effect<PacingEffort | undefined>;
    readonly applyAutoEffort: (input: {
      readonly driver: ProviderDriverKind;
      readonly modelSelection: ModelSelection;
      readonly role: ModelOrchestrationTaskRole;
    }) => Effect.Effect<ModelSelection>;
    readonly recordObservation: (input: ModelQuotaObservation) => Effect.Effect<void>;
    readonly observeRun: (
      input: RunInput,
    ) => Effect.Effect<
      ((result: RunObservation) => Effect.Effect<void>) | undefined,
      never,
      Scope.Scope
    >;
  }
>()("t3/usage/QuotaEffortLearner") {}

export const isEffortOption = (id: string, descriptors?: ReadonlyArray<ProviderOptionDescriptor>) =>
  id === "reasoningEffort" ||
  id === "effort" ||
  id === "thinkingLevel" ||
  id === "thought_level" ||
  descriptors?.some((descriptor) => descriptor.id === id && descriptor.role === "reasoning") ===
    true;

export function effortDescriptor(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): SelectProviderOptionDescriptor | undefined {
  return descriptors?.find(
    (descriptor): descriptor is SelectProviderOptionDescriptor =>
      descriptor.type === "select" && isEffortOption(descriptor.id, descriptors),
  );
}

function reportedWindows(provider: ServerProvider, model: string, now: number) {
  const limits = provider.usageLimits;
  if (
    !limits ||
    limits.unavailable ||
    (provider.quotaMode !== undefined && provider.quotaMode !== "provider_reported") ||
    Date.parse(limits.checkedAt) < now - SNAPSHOT_MAX_AGE_MS ||
    Date.parse(limits.checkedAt) > now
  )
    return [];
  return limits.windows.filter(
    (window) =>
      (window.kind === "session" || window.kind === "weekly") &&
      (provider.driver !== "antigravity" || antigravityUsageWindowMatchesModel(window.id, model)) &&
      (window.modelIds === undefined || window.modelIds.includes(model)) &&
      (window.providerIds === undefined ||
        window.providerIds.includes(model.split("/")[0] ?? "")) &&
      Date.parse(window.resetsAt ?? "") > now,
  );
}

function pacingWindow(window: ServerProviderUsageWindow, now: number): PacingWindow {
  return {
    usedPercent: window.usedPercent,
    hoursUntilReset: (Date.parse(window.resetsAt ?? "") - now) / HOUR_MS,
    ...(window.windowDurationMins ? { durationHours: window.windowDurationMins / 60 } : {}),
  };
}

function quotaDelta(
  before: readonly ServerProviderUsageWindow[],
  after: readonly ServerProviderUsageWindow[],
  kind: "session" | "weekly",
) {
  const values = before.flatMap((previous) => {
    if (previous.kind !== kind) return [];
    const current = after.find(
      (window) => window.id === previous.id && window.resetsAt === previous.resetsAt,
    );
    return current && current.usedPercent > previous.usedPercent
      ? [current.usedPercent - previous.usedPercent]
      : [];
  });
  return values.length > 0 ? Math.max(...values) : null;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const providers = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const antigravity = yield* AntigravityUsageEstimate.AntigravityUsageEstimate;
  const running = new Map<ProviderInstanceId, Set<{ overlapped: boolean }>>();
  let insertsSinceCapTrim = 0;

  const recordObservation = Effect.fn("QuotaEffortLearner.recordObservation")(
    function* (input: ModelQuotaObservation) {
      const now = yield* Clock.currentTimeMillis;
      if (
        !Number.isSafeInteger(input.observedAt) ||
        input.observedAt > now ||
        input.observedAt < now - MAX_AGE_MS
      )
        return;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const inserted = yield* sql<{ readonly id: string }>`
            INSERT INTO model_quota_effort_observations (
              id, instance_id, driver, model, effort, task_role, tokens_used, duration_ms,
              session_quota_delta_pct, weekly_quota_delta_pct, outcome, observed_at
            ) VALUES (
              ${input.id}, ${input.instanceId}, ${input.driver}, ${input.model}, ${input.effort},
              ${input.role}, ${input.tokensUsed}, ${input.durationMs}, ${input.sessionQuotaDeltaPct},
              ${input.weeklyQuotaDeltaPct}, ${input.outcome}, ${input.observedAt}
            ) ON CONFLICT (id) DO NOTHING
            RETURNING id
          `;
          if (inserted.length === 0) return;
          yield* sql`
            DELETE FROM model_quota_effort_observations
            WHERE observed_at < ${now - MAX_AGE_MS}
          `;
          if (insertsSinceCapTrim === 0 || insertsSinceCapTrim >= 64) {
            insertsSinceCapTrim = 1;
            yield* sql`
              DELETE FROM model_quota_effort_observations
              WHERE rowid IN (
                SELECT rowid FROM model_quota_effort_observations
                ORDER BY observed_at DESC, rowid DESC LIMIT -1 OFFSET ${MAX_OBSERVATIONS}
              )
            `;
          } else {
            insertsSinceCapTrim += 1;
          }
        }),
      );
    },
    Effect.catch((error) => Effect.logWarning("Could not record model effort usage.", { error })),
  );

  const recommendEffort = Effect.fn("QuotaEffortLearner.recommendEffort")(
    function* ({
      provider,
      model,
      role,
      supportedEfforts,
    }: Parameters<QuotaEffortLearner["Service"]["recommendEffort"]>[0]) {
      const driver = provider.driver;
      if (
        !isPacingDriver(driver) ||
        !supportedEfforts.some((effort) => isPacingEffort(driver, effort))
      ) {
        return undefined;
      }
      const now = yield* Clock.currentTimeMillis;
      const windows = reportedWindows(provider, model, now).toSorted(
        (a, b) => b.usedPercent - a.usedPercent,
      );
      const sessionWindow = windows.find(({ kind }) => kind === "session");
      const weeklyWindow = windows.find(({ kind }) => kind === "weekly");
      const local =
        provider.quotaMode === "local_estimate" && driver === "antigravity"
          ? provider.usageEstimate
          : undefined;
      const calibration =
        local?.modelFamily === AntigravityUsageEstimate.resolveAntigravityUsageModelFamily(model)
          ? yield* antigravity.readCalibration(provider.instanceId, model)
          : undefined;
      const reset = local?.reset;
      const localReset =
        reset?.kind === "direct"
          ? reset.retryAfterAt
          : reset?.kind === "estimated"
            ? reset.estimatedResetAt
            : undefined;
      const session = sessionWindow
        ? pacingWindow(sessionWindow, now)
        : calibration &&
            local?.usedPercent !== undefined &&
            localReset &&
            Date.parse(localReset) > now
          ? {
              usedPercent: local.maxPercent ?? local.usedPercent,
              hoursUntilReset: (Date.parse(localReset) - now) / HOUR_MS,
              durationHours: calibration.windowDurationMs
                ? calibration.windowDurationMs / HOUR_MS
                : SESSION_HOURS,
            }
          : undefined;
      if (session === undefined) return undefined;

      const rows = yield* sql<ObservationRow>`
        SELECT effort, outcome, task_role, tokens_used, session_quota_delta_pct, weekly_quota_delta_pct, observed_at
        FROM model_quota_effort_observations
        WHERE instance_id = ${provider.instanceId} AND model = ${model} AND driver = ${driver}
          AND observed_at >= ${now - MAX_AGE_MS}
        ORDER BY observed_at DESC, rowid DESC LIMIT ${RECENT_MODEL_OBSERVATIONS}
      `;
      const [velocity] = yield* sql<{ readonly turns: number }>`
        SELECT count(*) AS turns FROM model_quota_effort_observations
        WHERE instance_id = ${provider.instanceId} AND driver = ${driver}
          AND observed_at > ${now - HOUR_MS}
      `;
      return paceQuotaEffort({
        driver,
        role,
        supportedEfforts,
        session,
        weekly: weeklyWindow ? pacingWindow(weeklyWindow, now) : undefined,
        turnRatePerHour: velocity?.turns || 6,
        capacityMultiplier:
          driver === "antigravity"
            ? antigravityCapacityPrior(`${provider.auth.label ?? ""} ${sessionWindow?.label ?? ""}`)
            : 1,
        observations: rows.map((row) => {
          const capacity = calibration?.medianTokensToExhaustion;
          const calls = calibration?.medianCallsToExhaustion;
          const calibratedBurn =
            capacity && row.tokens_used > 0
              ? Math.min(100, (100 * row.tokens_used) / capacity)
              : calls && row.outcome === "success"
                ? Math.min(100, 100 / calls)
                : null;
          return {
            effort: row.effort,
            outcome: row.outcome,
            role: row.task_role,
            observedAt: row.observed_at,
            sessionQuotaDeltaPct: row.session_quota_delta_pct ?? calibratedBurn,
            weeklyQuotaDeltaPct: row.weekly_quota_delta_pct,
          };
        }),
      });
    },
    NodeSqliteClient.readOnly,
    Effect.catch((error) =>
      Effect.logWarning("Could not read model effort observations.", { error }).pipe(
        Effect.as(undefined),
      ),
    ),
  );

  const observeRun = Effect.fn("QuotaEffortLearner.observeRun")(function* (input: RunInput) {
    const { instanceId, model, options } = input.modelSelection;
    const run = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const active = running.get(instanceId) ?? new Set<{ overlapped: boolean }>();
        const run = { overlapped: active.size > 0 };
        for (const other of active) other.overlapped = true;
        active.add(run);
        running.set(instanceId, active);
        return run;
      }),
      (run) =>
        Effect.sync(() => {
          const active = running.get(instanceId);
          active?.delete(run);
          if (active?.size === 0) running.delete(instanceId);
        }),
    );

    const startedAt = yield* Clock.currentTimeMillis;
    const instance = yield* providers.getInstance(instanceId);
    const provider = yield* instance?.snapshot.getSnapshot ?? Effect.undefined;
    if (!provider || provider.quotaMode === "off" || provider.quotaMode === "linked_source")
      return undefined;
    const advertised = provider.models.find(
      (entry) => entry.slug === model || entry.aliases?.includes(model),
    );
    const descriptors = advertised?.capabilities?.optionDescriptors;
    const descriptor = effortDescriptor(descriptors);
    const effort =
      options?.find(({ id }) => isEffortOption(id, descriptors))?.value ??
      (descriptor && getProviderOptionCurrentValue(descriptor));
    if (!isPacingEffort(input.driver, effort)) return undefined;
    const selectedModel = advertised?.slug ?? model;
    const before = reportedWindows(provider, selectedModel, startedAt);
    return Effect.fn("QuotaEffortLearner.recordCompletedRun")(function* (result: RunObservation) {
      const live = yield* providers.getInstance(instanceId);
      if (live !== instance) return;
      const current = yield* live?.snapshot.getSnapshot ?? Effect.undefined;
      if (!current || current.quotaMode !== provider.quotaMode) return;
      const modelMatches =
        result.model === undefined ||
        result.model === model ||
        result.model === advertised?.slug ||
        advertised?.aliases?.includes(result.model) ||
        (input.driver === "codex" && codexModelFamily(result.model) === codexModelFamily(model));
      if (!modelMatches) return;
      const nextReading = current.usageLimits;
      const nextCheckedAt = Date.parse(nextReading?.checkedAt ?? "");
      const after =
        !run.overlapped &&
        nextCheckedAt >= startedAt &&
        nextReading?.checkedAt !== provider.usageLimits?.checkedAt &&
        nextReading?.credentialFingerprint === provider.usageLimits?.credentialFingerprint &&
        current.auth.email === provider.auth.email &&
        current.auth.label === provider.auth.label
          ? reportedWindows(current, selectedModel, result.observedAt)
          : [];
      yield* recordObservation({
        ...input,
        instanceId,
        model: selectedModel,
        effort,
        tokensUsed: result.tokensUsed,
        durationMs: Math.max(0, result.observedAt - startedAt),
        outcome: result.outcome,
        observedAt: result.observedAt,
        sessionQuotaDeltaPct: quotaDelta(before, after, "session"),
        weeklyQuotaDeltaPct: quotaDelta(before, after, "weekly"),
      });
    });
  });

  const applyAutoEffort: QuotaEffortLearner["Service"]["applyAutoEffort"] = Effect.fn(
    "QuotaEffortLearner.applyAutoEffort",
  )(
    function* (input) {
      if (
        !isPacingDriver(input.driver) ||
        /-thinking-(?:low|medium|high|max)$/.test(input.modelSelection.model)
      ) {
        return input.modelSelection;
      }
      const instance = yield* providers.getInstance(input.modelSelection.instanceId);
      const provider = yield* instance?.snapshot.getSnapshot ?? Effect.undefined;
      if (!provider) return input.modelSelection;
      const advertised = provider.models.find(
        (entry) =>
          entry.slug === input.modelSelection.model ||
          entry.aliases?.includes(input.modelSelection.model),
      );
      const descriptors = advertised?.capabilities?.optionDescriptors;
      const descriptor = effortDescriptor(descriptors);
      if (!descriptor) return input.modelSelection;
      const currentOptions = input.modelSelection.options ?? [];
      if (currentOptions.some(({ id }) => isEffortOption(id, descriptors))) {
        return input.modelSelection;
      }
      const supportedEfforts = descriptor.options
        .filter(({ id }) => !descriptor.promptInjectedValues?.includes(id))
        .map(({ id }) => id);
      const recommended = yield* recommendEffort({
        provider,
        model: advertised?.slug ?? input.modelSelection.model,
        role: input.role,
        supportedEfforts,
      });
      if (!recommended) return input.modelSelection;
      return {
        ...input.modelSelection,
        options: [...currentOptions, { id: descriptor.id, value: recommended }],
      };
    },
    (effect, input) => effect.pipe(Effect.orElseSucceed(() => input.modelSelection)),
  );

  return QuotaEffortLearner.of({
    recommendEffort,
    applyAutoEffort,
    recordObservation,
    observeRun,
  });
});

export const layer = Layer.effect(QuotaEffortLearner, make);
