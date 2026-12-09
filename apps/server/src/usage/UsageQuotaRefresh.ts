import {
  ServerSettingsError,
  type ProviderInstanceId,
  type ProviderInstanceMutation,
  type ServerSettingsPatch,
  type UsageLimitSourceId,
} from "@t3tools/contracts";
import { canonicalQuotaEndpoint } from "@t3tools/shared/usageLimits";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Scope from "effect/Scope";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { UsageLimitSources } from "./UsageLimitSources.ts";
import { resolveLinkedQuotaSourceId } from "./quotaPolicy.ts";
import { makeQuotaSingleFlight } from "./quotaSingleFlight.ts";

export const make = Effect.gen(function* () {
  const providers = yield* ProviderRegistry;
  const sources = yield* UsageLimitSources;
  const settings = yield* ServerSettingsService;
  const singleFlight = yield* makeQuotaSingleFlight<string>();
  let previous: unknown;
  let generation = 0;

  return Effect.fn("UsageQuotaRefresh.refresh")(function* (scope: {
    readonly sourceId?: UsageLimitSourceId | undefined;
    readonly providerInstanceId?: ProviderInstanceId | undefined;
  }) {
    const current = yield* settings.getQuotaSettings.pipe(Effect.orElseSucceed(() => undefined));
    if (current === undefined) return;
    const snapshots = yield* providers.getProviders;
    const basis = {
      instances: current.settings.providerInstances,
      sourceVersions: Object.keys(current.settings.usageLimitSources).map((id) =>
        current.credentialVersion(id),
      ),
      sources: current.settings.usageLimitSources,
      routes: snapshots.map(
        ({ instanceId, auth, linkedUsageSourceId, linkedUsageSourceInvalidated }) => [
          instanceId,
          auth.endpoint,
          auth.email,
          auth.workspaceId,
          auth.profileId,
          linkedUsageSourceId,
          linkedUsageSourceInvalidated,
        ],
      ),
    };
    if (!Equal.equals(previous, basis)) {
      generation += 1;
      previous = basis;
    }
    if (scope.sourceId !== undefined) {
      return yield* singleFlight(
        `${generation}:source:${scope.sourceId}`,
        sources.refreshSource(scope.sourceId),
      );
    }
    const instanceId = scope.providerInstanceId;
    if (instanceId === undefined) {
      return yield* singleFlight(
        `${generation}:environment`,
        Effect.all([sources.refresh, providers.refreshUsageLimits()], {
          concurrency: 2,
          discard: true,
        }),
      );
    }
    const provider = snapshots.find((row) => row.instanceId === instanceId);
    const endpoint = provider?.auth.endpoint;
    const sourceId =
      provider?.enabled && endpoint && !provider.linkedUsageSourceInvalidated
        ? resolveLinkedQuotaSourceId(
            current.settings,
            provider.driver,
            endpoint,
            instanceId,
            provider.auth,
          )
        : undefined;
    const refresh =
      sourceId === undefined
        ? providers.refreshUsageLimits(instanceId)
        : sources.refreshSource(sourceId);
    yield* singleFlight(`${generation}:instance:${instanceId}`, refresh);
  });
});

export const makeUpdateProviderInstance = Effect.gen(function* () {
  const providers = yield* ProviderRegistry;
  const settings = yield* ServerSettingsService;
  const sources = yield* UsageLimitSources;
  const scope = yield* Scope.Scope;
  return Effect.fn("UsageQuotaRefresh.updateProviderInstance")(function* (
    mutation: ProviderInstanceMutation,
    patch: ServerSettingsPatch,
  ) {
    if (mutation.operation !== "usagePolicy" || mutation.linkedUsageSourceId == null) {
      return yield* settings.updateProviderInstance(mutation, patch);
    }
    const provider = (yield* providers.getProviders).find(
      ({ instanceId }) => instanceId === mutation.instanceId,
    );
    const endpoint = provider?.auth.endpoint && canonicalQuotaEndpoint(provider.auth.endpoint);
    if (
      !endpoint ||
      provider?.driver !== mutation.driver ||
      provider.auth.status === "unauthenticated"
    ) {
      return yield* new ServerSettingsError({
        settingsPath: "<current>",
        operation: "link-usage-source",
        providerInstanceId: mutation.instanceId,
      });
    }
    const { email, profileId, workspaceId } = provider.auth;
    const account =
      email || profileId || workspaceId ? { email, profileId, workspaceId } : undefined;
    const saved = yield* settings.updateProviderInstance(mutation, patch, { endpoint, account });
    yield* sources.refreshSource(mutation.linkedUsageSourceId).pipe(Effect.forkIn(scope));
    return saved;
  });
});
