import {
  isProviderAvailable,
  ProjectId,
  resolveProjectProviderInstanceEnabled,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { instanceHubs, isUsageLimitSourceStale } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Digest from "effect/crypto/Digest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { requireAdvertisedModel, withWorkspaceModels } from "../mcp/OrchestratorMcpService.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import { resolveLinkedQuotaSourceId } from "../usage/quotaPolicy.ts";
import { isProjectPath } from "./WorkflowAgents.ts";
import type { QuotaCandidate, QuotaReading, QuotaSnapshot } from "./workflowQuotaSelection.ts";

export interface QuotaReadOptions {
  readonly instanceIds?: readonly string[];
  readonly refresh?: boolean;
  readonly refreshStaleSources?: boolean | undefined;
  readonly maxAgeMs?: number | undefined;
}

export class WorkflowQuota extends Context.Service<
  WorkflowQuota,
  {
    readonly read: (options?: QuotaReadOptions) => Effect.Effect<QuotaSnapshot>;
    readonly eligible: (
      project: string,
      candidates: readonly QuotaCandidate[],
    ) => Effect.Effect<readonly QuotaCandidate[]>;
  }
>()("t3/workflows/WorkflowQuota") {}

export const unavailable = WorkflowQuota.of({
  read: Effect.fn("WorkflowQuota.read")(() => Effect.succeed([])),
  eligible: Effect.fn("WorkflowQuota.eligible")(() => Effect.succeed([])),
});

function compactWindow(window: ServerProviderUsageWindow) {
  const { id, kind, usedPercent, resetsAt, windowDurationMins, modelIds, providerIds } = window;
  return {
    id,
    kind,
    usedPercent,
    ...(resetsAt === undefined ? {} : { resetsAt }),
    ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
    ...(modelIds === undefined ? {} : { modelIds }),
    ...(providerIds === undefined ? {} : { providerIds }),
  };
}

function reading(limits: ServerProviderUsageLimits | undefined): QuotaReading {
  return {
    checkedAt: limits?.checkedAt ?? null,
    windows: limits?.unavailable ? [] : (limits?.windows.map(compactWindow) ?? []),
    ...resetCredits(limits ? [limits] : []),
  };
}

function resetCredits(limits: readonly ServerProviderUsageLimits[]) {
  const credits = limits.flatMap(({ resetCredits }) => (resetCredits ? [resetCredits] : []));
  if (credits.length === 0) return {};
  const availableCount = credits.reduce((count, credit) => count + credit.availableCount, 0);
  const expiries = credits
    .flatMap(({ availableCount, nextExpiresAt }) =>
      availableCount > 0 && nextExpiresAt !== undefined ? [Date.parse(nextExpiresAt)] : [],
    )
    .filter(Number.isFinite);
  const earliest = Math.min(...expiries);
  return {
    resetCredits: {
      availableCount,
      ...(credits.some(({ options }) => options?.length) ? { scoped: true } : {}),
      ...(Number.isFinite(earliest)
        ? { nextExpiresAt: DateTime.formatIso(DateTime.makeUnsafe(earliest)) }
        : {}),
    },
  };
}

function instanceView(
  provider: ServerProvider,
  sources: readonly UsageLimitSourceSnapshot[],
  domain?: string,
): QuotaSnapshot[number] {
  const { instanceId, driver, usageLimits } = provider;
  if (
    provider.quotaMode === "off" ||
    provider.quotaMode === "local_estimate" ||
    (driver === "antigravity" && provider.quotaMode !== "provider_reported")
  ) {
    return { instanceId, driver, status: "unknown", checkedAt: null, windows: [] };
  }
  const hubs = instanceHubs(provider, sources);
  if (hubs.length === 0) {
    const native = reading(provider.quotaMode === "linked_source" ? undefined : usageLimits);
    return {
      instanceId,
      driver,
      status: native.windows.length > 0 ? "known" : "unknown",
      ...native,
    };
  }

  const readings = new Map<
    string,
    NonNullable<QuotaSnapshot[number]["pool"]>["readings"][number]
  >();
  const limits: ServerProviderUsageLimits[] = [];
  let latest = -Infinity;
  for (const account of hubs.flatMap((hub) => hub.accounts)) {
    if (account.models?.length === 0) continue;
    const quota = reading(account.usageLimits);
    const compact = {
      driver: account.driver,
      ...quota,
      ...(account.models === undefined ? {} : { models: [...new Set(account.models)].sort() }),
    };
    const key = JSON.stringify(compact);
    readings.set(key, { ...compact, count: (readings.get(key)?.count ?? 0) + 1 });
    limits.push(account.usageLimits);
    if (quota.windows.length > 0) {
      const checkedAt = Date.parse(quota.checkedAt ?? "");
      if (Number.isFinite(checkedAt)) latest = Math.max(latest, checkedAt);
    }
  }
  const unreadModels = [...new Set(hubs.flatMap((hub) => hub.unreadModels ?? []))].sort();
  return {
    instanceId,
    driver,
    status: Number.isFinite(latest) ? "known" : "unknown",
    checkedAt: Number.isFinite(latest) ? DateTime.formatIso(DateTime.makeUnsafe(latest)) : null,
    windows: [],
    ...resetCredits(limits),
    pool: {
      ...(domain === undefined ? {} : { domain }),
      incomplete: hubs.some(
        (hub) =>
          hub.error !== undefined ||
          hub.routeCoverageUnknown === true ||
          hub.unreadModels === null ||
          (hub.unreadModels === undefined && !!hub.unreadProviders?.length),
      ),
      ...(unreadModels.length > 0 ? { unreadModels } : {}),
      readings: [...readings.values()],
    },
  };
}

const make = Effect.gen(function* () {
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const projects = yield* ProjectService.ProjectService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const sources = yield* UsageLimitSources.UsageLimitSources;
  const digest = yield* Effect.serviceOption(Digest.Digest);
  const instanceViews = Effect.fn("WorkflowQuota.instanceViews")(function* (
    providers: readonly ServerProvider[],
    current: readonly UsageLimitSourceSnapshot[],
  ) {
    return yield* Effect.forEach(providers, (provider) =>
      Effect.gen(function* () {
        const [hub] = instanceHubs(provider, current);
        const hashed =
          hub?.endpoint === undefined || Option.isNone(digest)
            ? undefined
            : yield* digest.value
                .digest(Digest.sha256, new TextEncoder().encode(hub.endpoint))
                .pipe(
                  Effect.map((hash) => hash.slice(0, 12).toHex()),
                  Effect.orElseSucceed(() => undefined),
                );
        return instanceView(provider, current, hashed);
      }),
    );
  });

  const read = Effect.fn("WorkflowQuota.read")(function* (options?: QuotaReadOptions) {
    const ids = options?.instanceIds === undefined ? undefined : new Set(options.instanceIds);
    const selected = (all: readonly ServerProvider[]) =>
      all.filter(
        (provider) => provider.enabled && (ids === undefined || ids.has(provider.instanceId)),
      );
    const cachedProviders = selected(yield* providers.getProviders);
    const before = yield* sources.current;
    if (ids !== undefined && cachedProviders.length === 0) {
      return yield* instanceViews(cachedProviders, before);
    }
    if (options?.refresh === false) {
      if (options.refreshStaleSources !== true) {
        return yield* instanceViews(cachedProviders, before);
      }
      const quotaSettings = yield* settings.getQuotaSettings.pipe(
        Effect.map(({ settings }) => settings),
        Effect.orElseSucceed(() => undefined),
      );
      if (quotaSettings === undefined) {
        return yield* instanceViews(cachedProviders, before);
      }
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const staleIds = new Set(
        cachedProviders.flatMap(({ auth, driver, instanceId, linkedUsageSourceInvalidated }) => {
          if (!auth.endpoint || linkedUsageSourceInvalidated) return [];
          const id = resolveLinkedQuotaSourceId(
            quotaSettings,
            driver,
            auth.endpoint,
            instanceId,
            auth,
          );
          if (id === undefined) return [];
          const snapshot = before.find((candidate) => candidate.id === id);
          return snapshot === undefined ||
            isUsageLimitSourceStale(snapshot, nowMs, options.maxAgeMs)
            ? [id]
            : [];
        }),
      );
      if (staleIds.size === 0) {
        return yield* instanceViews(cachedProviders, before);
      }
      yield* Effect.forEach(staleIds, sources.refreshSource, {
        concurrency: 4,
        discard: true,
      }).pipe(Effect.timeout("8 seconds"), Effect.ignore, Effect.interruptible);
      return yield* instanceViews(cachedProviders, yield* sources.current);
    }

    const quotaSettings = yield* settings.getQuotaSettings.pipe(
      Effect.map(({ settings }) => settings),
      Effect.orElseSucceed(() => undefined),
    );
    const sourceIds = new Set(
      cachedProviders.flatMap(({ auth, driver, instanceId, linkedUsageSourceInvalidated }) => {
        if (!auth.endpoint || !quotaSettings || linkedUsageSourceInvalidated) return [];
        const id = resolveLinkedQuotaSourceId(
          quotaSettings,
          driver,
          auth.endpoint,
          instanceId,
          auth,
        );
        return id === undefined ? [] : [id];
      }),
    );
    const refreshSources = Effect.forEach(sourceIds, sources.refreshSource, {
      concurrency: 4,
      discard: true,
    });
    const refreshProviders =
      ids === undefined
        ? providers.refreshUsageLimits()
        : Effect.forEach(
            cachedProviders,
            ({ instanceId }) => providers.refreshUsageLimits(instanceId),
            { concurrency: 4, discard: true },
          );
    yield* Effect.all([refreshProviders, refreshSources], {
      concurrency: "unbounded",
      discard: true,
    }).pipe(Effect.timeout("10 seconds"), Effect.ignore, Effect.interruptible);

    const current = yield* sources.current;
    return yield* instanceViews(selected(yield* providers.getProviders), current);
  });

  const eligible = Effect.fn("WorkflowQuota.eligible")(
    function* (reference: string, candidates: readonly QuotaCandidate[]) {
      const project = yield* isProjectPath(reference)
        ? projects.getByWorkspaceRoot(reference)
        : projects.getById(ProjectId.make(reference));
      if (Option.isNone(project)) return [];
      const { id, workspaceRoot } = project.value;
      const currentSettings = yield* settings.getSettings;
      const orchestrationInstances = new Set(yield* adapters.list());
      const catalog = withWorkspaceModels(yield* providers.getProviders, workspaceRoot);
      return yield* Effect.filter(candidates, ({ instanceId, model }) => {
        const provider = catalog.find((candidate) => candidate.instanceId === instanceId);
        return provider?.enabled === true &&
          provider.installed &&
          isProviderAvailable(provider) &&
          provider.status !== "error" &&
          provider.status !== "disabled" &&
          provider.auth.status !== "unauthenticated" &&
          orchestrationInstances.has(provider.instanceId) &&
          resolveProjectProviderInstanceEnabled(currentSettings, id, provider.instanceId)
          ? requireAdvertisedModel(provider, model).pipe(Effect.isSuccess)
          : Effect.succeed(false);
      });
    },
    Effect.orElseSucceed(() => []),
  );

  return WorkflowQuota.of({ read, eligible });
});

export const layer = Layer.effect(WorkflowQuota, make);
