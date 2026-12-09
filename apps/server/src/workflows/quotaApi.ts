import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { checkOptions } from "./options.ts";
import { step, waitForQuota } from "./workflow.ts";
import { WorkflowQuota, type QuotaReadOptions } from "./WorkflowQuota.ts";
import {
  QuotaSnapshot,
  QuotaDiagnostics,
  QuotaUnavailableReason,
  selectQuotaCandidate,
  type QuotaCandidate,
  type QuotaSelectionOptions,
} from "./workflowQuotaSelection.ts";

const Decision = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal("selected"),
    candidate: Schema.Struct({
      instanceId: Schema.String,
      model: Schema.String,
      options: Schema.optional(
        Schema.Array(
          Schema.Struct({
            id: Schema.String,
            value: Schema.Union([Schema.String, Schema.Boolean]),
          }),
        ),
      ),
      priority: Schema.optional(Schema.Number),
      when: Schema.optional(Schema.Literals(["any", "paced", "surplus"])),
    }),
    reason: Schema.String,
    diagnostics: Schema.optionalKey(QuotaDiagnostics),
  }),
  Schema.Struct({
    outcome: Schema.Literal("unavailable"),
    reason: Schema.String,
    diagnostics: Schema.optionalKey(QuotaDiagnostics),
    code: QuotaUnavailableReason.pipe(Schema.withDecodingDefault(Effect.succeed("mixed" as const))),
    earliestRecoveryAt: Schema.NullOr(Schema.String),
  }),
]);

const read = (options?: QuotaReadOptions) =>
  Effect.flatMap(WorkflowQuota, (service) => {
    checkOptions("quota.read", options, ["instanceIds", "refresh", "refreshStaleSources"]);
    return service.read(options);
  });

const choose = (
  name: string,
  candidates: readonly QuotaCandidate[],
  options?: QuotaSelectionOptions &
    Pick<QuotaReadOptions, "refresh" | "refreshStaleSources"> & { readonly project?: string },
) =>
  step(
    name,
    { returns: Decision },
    Effect.gen(function* () {
      checkOptions("quota.choose", options, [
        "project",
        "refresh",
        "refreshStaleSources",
        "sessionThresholdPercent",
        "aheadMarginPercent",
        "maxAgeMs",
        "strategy",
        "workload",
      ]);
      if (options?.strategy !== undefined && options.strategy !== "codex-pace") {
        return yield* Effect.die(new Error("Unknown quota selection strategy."));
      }
      if (
        options?.workload !== undefined &&
        options.workload !== "heavy" &&
        options.workload !== "light"
      ) {
        return yield* Effect.die(new Error("Unknown quota workload."));
      }
      const service = yield* WorkflowQuota;
      const eligible =
        options?.project === undefined
          ? candidates
          : yield* service.eligible(options.project, candidates);
      if (options?.project !== undefined && candidates.length > 0 && eligible.length === 0) {
        return {
          outcome: "unavailable" as const,
          code: "no_eligible" as const,
          reason: "No candidate provider and model is available for this project.",
          earliestRecoveryAt: null,
        };
      }
      const snapshot = yield* service.read({
        instanceIds: eligible.map(({ instanceId }) => instanceId),
        ...(options?.refresh === undefined ? {} : { refresh: options.refresh }),
        ...(options?.refreshStaleSources === undefined
          ? {}
          : { refreshStaleSources: options.refreshStaleSources }),
        ...(options?.maxAgeMs === undefined ? {} : { maxAgeMs: options.maxAgeMs }),
      });
      return selectQuotaCandidate(eligible, snapshot, yield* Clock.currentTimeMillis, options);
    }),
  );

const waitForAvailability = Effect.fn("quota.waitForAvailability")(function* (
  name: string,
  options: {
    readonly generation: number;
    readonly decision?: Extract<typeof Decision.Type, { outcome: "unavailable" }>;
    readonly turnResetAt?: string | null;
  },
) {
  checkOptions("quota.waitForAvailability", options, ["generation", "decision", "turnResetAt"]);
  if (!Number.isSafeInteger(options.generation) || options.generation < 0) {
    return yield* Effect.die(new Error("Quota wait generation must be a nonnegative integer."));
  }
  if (
    options.decision?.code !== "quota_exhausted" &&
    (options.turnResetAt === undefined ||
      options.decision?.code === "no_eligible" ||
      options.decision?.code === "budget_policy")
  )
    return null;
  return yield* waitForQuota(name, {
    generation: options.generation,
    ...(options.decision === undefined
      ? {}
      : { candidateResetAt: options.decision.earliestRecoveryAt }),
    ...(options.turnResetAt === undefined ? {} : { turnResetAt: options.turnResetAt }),
  });
});

export const quota = {
  read,
  select: selectQuotaCandidate,
  choose,
  waitForAvailability,
  Snapshot: QuotaSnapshot,
};
