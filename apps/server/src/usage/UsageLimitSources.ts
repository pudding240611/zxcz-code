import {
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  HttpQuotaResponse,
  UsageLimitSourceError,
  type UsageLimitSourceConsumeResetCreditInput,
  type ProviderConsumeResetCreditResult,
  type ProviderInstanceId,
  type ProviderDriverKind,
  UsageLimitSourceConfig,
  settingsSecretLiteral,
  type UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
  ProviderDriverKind as DriverKind,
} from "@t3tools/contracts";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import {
  canonicalCpaManagementEndpoint,
  hubHasUnreadRoutes,
  hubRoutes,
} from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Scope from "effect/Scope";
import * as HttpClientError from "effect/http/HttpClientError";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ResetCreditCoordinator from "../provider/resetCreditCoordinator.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { resolveSettingsSecrets } from "../secrets/settingsSecretValue.ts";
import * as Settings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import { windowLimitsModel } from "../provider/claudeUsageLimits.ts";
import { makeCliproxyApi } from "./cliproxyApi.ts";
import { canReadCpaQuota, resolveLinkedQuotaSourceId } from "./quotaPolicy.ts";
import { makeQuotaSingleFlight } from "./quotaSingleFlight.ts";

const decodeHttpQuotaJson = Schema.decodeUnknownEffect(Schema.fromJsonString(HttpQuotaResponse));
const decodeHttpQuotaResponse = Effect.fn("UsageLimitSources.decodeHttpQuotaResponse")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  let bytes = 0;
  const text = yield* response.stream.pipe(
    Stream.mapEffect((chunk) => {
      bytes += chunk.byteLength;
      return bytes > 1024 * 1024
        ? Effect.fail(
            new HttpClientError.DecodeError({
              request: response.request,
              response,
              description: "HTTP quota response exceeds 1 MiB.",
            }),
          )
        : Effect.succeed(chunk);
    }),
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (text, chunk) => text + chunk,
    ),
  );
  return yield* decodeHttpQuotaJson(text);
});

export class UsageLimitSources extends Context.Service<
  UsageLimitSources,
  {
    readonly current: Effect.Effect<ReadonlyArray<UsageLimitSourceSnapshot>>;
    readonly streamChanges: Stream.Stream<ReadonlyArray<UsageLimitSourceSnapshot>>;
    readonly refresh: Effect.Effect<void>;
    readonly refreshSource: (sourceId: UsageLimitSourceId) => Effect.Effect<void>;
    readonly consumeResetCredit: (
      input: UsageLimitSourceConsumeResetCreditInput,
    ) => Effect.Effect<ProviderConsumeResetCreditResult, UsageLimitSourceError>;
  }
>()("t3/usage/UsageLimitSources") {}

function sourceLabel(id: string, config: UsageLimitSourceConfig): string {
  if (config.label) return config.label;
  const fallback = id.trim() || "Usage limit source";
  try {
    return new URL(config.url).host || fallback;
  } catch {
    return fallback;
  }
}

/**
 * A refused read of one account keeps its last good reading, as provider probes keep their bars
 * (see ServerProviderUsageLimits); a reading with none to keep stays listed as unreadable.
 */
function keepLastGoodReadings(
  previous: ReadonlyArray<UsageLimitSourceSnapshot>,
  next: ReadonlyArray<UsageLimitSourceSnapshot>,
): ReadonlyArray<UsageLimitSourceSnapshot> {
  return next.map((source) => {
    // Auth file names can be reused, so only the same hub and login may lend a reading.
    const before = previous.find(
      (candidate) => candidate.id === source.id && candidate.endpoint === source.endpoint,
    );
    if (!before) return source;
    const cached = before.staleAccounts ?? before.accounts;
    const lastReading = (account: UsageLimitSourceSnapshot["accounts"][number]) =>
      account.lastKnownLimits ??
      (account.usageLimits.unavailable || account.usageLimits.windows.length === 0
        ? undefined
        : account.usageLimits);
    if (source.error !== undefined && source.kind === "cliproxy") {
      return {
        ...source,
        staleAccounts: cached.filter(
          (account) =>
            (account.email !== undefined || account.workspaceId !== undefined) &&
            lastReading(account) !== undefined,
        ),
      };
    }
    return {
      ...source,
      accounts: source.accounts.map((account) => {
        if (account.usageLimits.unavailable?.reason !== "probeFailed") return account;
        // Without a listed login, a reused auth file name cannot be told apart from the old one.
        if (account.email === undefined && account.workspaceId === undefined) return account;
        const last = cached.find(
          (candidate) =>
            candidate.id === account.id &&
            candidate.driver === account.driver &&
            candidate.email === account.email &&
            candidate.workspaceId === account.workspaceId,
        );
        const lastKnownLimits = last && lastReading(last);
        if (!lastKnownLimits) return account;
        return { ...account, lastKnownLimits };
      }),
    };
  });
}

function missingManagementKey(config: UsageLimitSourceConfig): string {
  return typeof config.managementKey === "string"
    ? "No management key configured."
    : "Could not read the management key from its secret provider.";
}

/** @public */
export const make = Effect.gen(function* () {
  const api = yield* makeCliproxyApi;
  const http = yield* HttpClient.HttpClient;
  const settingsService = yield* Settings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const resetCreditCoordinatorOption = yield* Effect.serviceOption(
    ResetCreditCoordinator.ResetCreditCoordinator,
  );
  const resetCreditCoordinator = Option.isSome(resetCreditCoordinatorOption)
    ? resetCreditCoordinatorOption.value
    : yield* ResetCreditCoordinator.makeFallback;
  const readManagementKey = Effect.fn("UsageLimitSources.readManagementKey")(function* (
    id: UsageLimitSourceId,
    config: UsageLimitSourceConfig,
  ) {
    if (config.managementKey === SECRET_REDACTED)
      return yield* settingsService.readUsageLimitSourceCredential(id);
    const resolved = yield* resolveSettingsSecrets(secrets, UsageLimitSourceConfig, config);
    return settingsSecretLiteral(resolved.managementKey);
  });
  const stateRef = yield* Ref.make<ReadonlyArray<UsageLimitSourceSnapshot>>([]);
  const changes = yield* Effect.acquireRelease(
    PubSub.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>(),
    PubSub.shutdown,
  );
  type Generation = {
    readonly config: UsageLimitSourceConfig;
    readonly credentialVersion: number;
    readonly retired: Deferred.Deferred<void>;
  };
  const generations = new Map<UsageLimitSourceId, Generation>();
  const runtimeSourceConfig = ({
    autoRedeemResetCredits: _autoRedeemResetCredits,
    ...runtime
  }: UsageLimitSourceConfig) => runtime;
  const sameConfig = (a: UsageLimitSourceConfig, b: UsageLimitSourceConfig | undefined) =>
    b?.enabled === true && Equal.equals(runtimeSourceConfig(a), runtimeSourceConfig(b));
  const settingsChanges = yield* settingsService.subscribeQuotaSettings;
  const scope = yield* Scope.Scope;

  const readSource = Effect.fn("UsageLimitSources.readSource")(function* (
    id: UsageLimitSourceId,
    config: UsageLimitSourceConfig,
    isCurrent: Effect.Effect<boolean>,
  ): Effect.fn.Return<UsageLimitSourceSnapshot | undefined> {
    if (!config.enabled || !(yield* isCurrent)) return undefined;
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const url = URL.parse(config.url);
    const endpoint =
      config.kind === "cliproxy" ? canonicalCpaManagementEndpoint(config.url) : undefined;
    const base = {
      id,
      kind: config.kind,
      label: sourceLabel(id, config),
      ...(endpoint !== undefined && url ? { origin: url.origin, endpoint } : {}),
      checkedAt,
    } as const;
    const managementKey = yield* readManagementKey(id, config);
    if (!(yield* isCurrent)) return undefined;
    if (config.kind === "http") {
      if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) {
        return { ...base, accounts: [], error: "Invalid HTTP quota source URL." };
      }
      if (
        (typeof config.managementKey !== "string" || config.managementKey === SECRET_REDACTED) &&
        !managementKey
      ) {
        return { ...base, accounts: [], error: "Could not resolve the quota source token." };
      }
      const request = HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeader("Accept", "application/json"),
      );
      const result = yield* http
        .execute(
          managementKey
            ? request.pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${managementKey}`))
            : request,
        )
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(decodeHttpQuotaResponse),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.timeout("10 seconds"),
          Effect.result,
        );
      return result._tag === "Success"
        ? { ...base, accounts: [], quotaAccounts: result.success.accounts }
        : { ...base, accounts: [], error: "Could not read the HTTP quota source." };
    }
    if (managementKey.length === 0) {
      return { ...base, accounts: [], error: missingManagementKey(config) };
    }
    const accounts = yield* api
      .readAccounts({
        url: config.url,
        managementKey,
        allowedProviders: config.allowedProviders,
        isCurrent,
      })
      .pipe(
        Effect.timeoutOrElse({
          duration: "25 seconds",
          orElse: () =>
            Effect.fail(new UsageLimitSourceError({ detail: "The hub quota check timed out." })),
        }),
        Effect.result,
      );
    if (accounts._tag === "Failure") {
      yield* Effect.logDebug("usage limit source read failed", { id, cause: accounts.failure });
      return { ...base, accounts: [], error: accounts.failure.detail };
    }
    const {
      unreadProviders,
      unreadModels,
      routeCoverageUnknown,
      routableAccountCount,
      disabledAccountCount,
    } = accounts.success;
    return {
      ...base,
      accounts: accounts.success.accounts,
      ...(unreadProviders.length > 0 ? { unreadProviders } : {}),
      ...(unreadModels === undefined ? {} : { unreadModels }),
      ...(routeCoverageUnknown ? { routeCoverageUnknown } : {}),
      ...(routableAccountCount === undefined ? {} : { routableAccountCount }),
      ...(disabledAccountCount > 0 ? { disabledAccountCount } : {}),
    };
  });

  const publish = Effect.fn("UsageLimitSources.publish")(function* (
    next: ReadonlyArray<UsageLimitSourceSnapshot>,
  ) {
    const changed = yield* Ref.modify(stateRef, (previous) =>
      Equal.equals(previous, next) ? [false, previous] : [true, next],
    );
    if (changed) yield* PubSub.publish(changes, next);
  });

  const syncGenerations = Effect.fn("UsageLimitSources.syncGenerations")(function* ({
    settings,
    credentialVersion,
  }: Settings.QuotaSettings) {
    const removed = new Set<UsageLimitSourceId>();
    for (const [id, generation] of generations) {
      if (
        sameConfig(generation.config, settings.usageLimitSources[id]) &&
        generation.credentialVersion === credentialVersion(id)
      )
        continue;
      removed.add(id);
      generations.delete(id);
      yield* Deferred.succeed(generation.retired, undefined);
    }
    for (const [rawId, config] of Object.entries(settings.usageLimitSources)) {
      const id = rawId as UsageLimitSourceId;
      if (config.enabled && !generations.has(id))
        generations.set(id, {
          config,
          credentialVersion: credentialVersion(id),
          retired: Deferred.makeUnsafe(),
        });
    }
    const previous = (yield* Ref.get(stateRef)).filter(
      (source) => !source.paused && !source.pending && !removed.has(source.id),
    );
    const existing = new Set(previous.map(({ id }) => id));
    const placeholders = Object.entries(settings.usageLimitSources).flatMap(([rawId, config]) => {
      if (config.kind !== "cliproxy") return [];
      const id = rawId as UsageLimitSourceId;
      if (existing.has(id)) return [];
      const endpoint = canonicalCpaManagementEndpoint(config.url);
      return [
        {
          id,
          kind: config.kind,
          label: sourceLabel(id, config),
          ...(endpoint === undefined ? {} : { endpoint }),
          checkedAt: DateTime.formatIso(DateTime.makeUnsafe(0)),
          ...(config.enabled ? { pending: true } : { paused: true }),
          accounts: [],
        },
      ];
    });
    const next = new Map([...previous, ...placeholders].map((source) => [source.id, source]));
    yield* publish(
      Object.keys(settings.usageLimitSources).flatMap((id) => {
        const source = next.get(id as UsageLimitSourceId);
        return source === undefined ? [] : [source];
      }),
    );
  });
  const runRefresh = yield* makeQuotaSingleFlight<object>();
  const refreshSlots = yield* Semaphore.make(4);
  const isCurrentGeneration = (id: UsageLimitSourceId, generation: Generation) =>
    settingsService.getQuotaSettings.pipe(
      Effect.map(
        ({ settings, credentialVersion }) =>
          generations.get(id) === generation &&
          generation.credentialVersion === credentialVersion(id) &&
          sameConfig(generation.config, settings.usageLimitSources[id]),
      ),
      Effect.orElseSucceed(() => false),
    );
  const refreshMatching = Effect.fn("UsageLimitSources.refresh")(
    function* (matches: (id: UsageLimitSourceId, config: UsageLimitSourceConfig) => boolean) {
      const targets = yield* settingsService.withQuotaSettingsSnapshot(
        Effect.fnUntraced(function* (settings) {
          yield* syncGenerations(settings);
          return [...generations].filter(([id, generation]) => matches(id, generation.config));
        }),
      );
      yield* Effect.forEach(
        targets,
        ([id, generation]) =>
          runRefresh(
            generation,
            Effect.gen(function* () {
              const snapshot = yield* refreshSlots
                .withPermit(readSource(id, generation.config, isCurrentGeneration(id, generation)))
                .pipe(
                  Effect.raceFirst(Deferred.await(generation.retired).pipe(Effect.as(undefined))),
                );
              if (!snapshot) return;
              yield* settingsService
                .withQuotaSettingsSnapshot(
                  Effect.fnUntraced(function* (current) {
                    yield* syncGenerations(current);
                    if (generations.get(id) !== generation) return;
                    const interval = resolveServerBackgroundActivitySettings(
                      current.settings,
                    ).providerHealthRefreshInterval;
                    const nextAttemptAt = Duration.isPositive(interval)
                      ? DateTime.formatIso(
                          DateTime.makeUnsafe(
                            Date.parse(snapshot.checkedAt) + Duration.toMillis(interval),
                          ),
                        )
                      : undefined;
                    const previous = yield* Ref.get(stateRef);
                    const reported = snapshot.accounts.some(
                      (account) => account.usageLimits.windows.length > 0,
                    );
                    const failed = snapshot.accounts.some(
                      (account) => account.usageLimits.unavailable?.reason === "probeFailed",
                    );
                    const failureStatus =
                      "error" in snapshot || (!reported && failed)
                        ? "probeFailed"
                        : !reported && snapshot.unreadProviders?.length
                          ? "unsupported"
                          : undefined;
                    const lastSuccessAt =
                      failureStatus !== undefined
                        ? previous.find((item) => item.id === id)?.diagnostics?.lastSuccessAt
                        : snapshot.checkedAt;
                    const [next] = keepLastGoodReadings(previous, [
                      {
                        ...snapshot,
                        diagnostics: {
                          ...(lastSuccessAt === undefined ? {} : { lastSuccessAt }),
                          ...(nextAttemptAt === undefined ? {} : { nextAttemptAt }),
                          ...(failureStatus === undefined ? {} : { failureStatus }),
                        },
                      },
                    ]);
                    if (next) {
                      const byId = new Map(previous.map((item) => [item.id, item]));
                      byId.set(id, next);
                      yield* publish([...byId.values()]);
                    }
                  }),
                )
                .pipe(Effect.ignore);
            }),
          ),
        { concurrency: 4, discard: true },
      );
    },
    Effect.ignoreCause({ log: true }),
  );
  const refresh = refreshMatching(() => true);
  const refreshSource = (sourceId: UsageLimitSourceId) => refreshMatching((id) => id === sourceId);
  const refreshEndpoint = (endpoint: string) =>
    refreshMatching(
      (_, config) =>
        config.kind === "cliproxy" && canonicalCpaManagementEndpoint(config.url) === endpoint,
    );

  // A redemption retires earlier refreshes before rechecking the affected hub aliases.
  const consumeResetCredit = Effect.fn("UsageLimitSources.consumeResetCredit")(function* (
    input: UsageLimitSourceConsumeResetCreditInput,
  ) {
    const { settings, credentialVersion } = yield* settingsService.getQuotaSettings.pipe(
      Effect.mapError(() => new UsageLimitSourceError({ detail: "Could not read hub settings." })),
    );
    const config = settings.usageLimitSources[input.sourceId];
    if (
      !config?.enabled ||
      config.kind !== "cliproxy" ||
      !canReadCpaQuota(config, DriverKind.make("codex"))
    ) {
      return yield* new UsageLimitSourceError({
        detail: "The usage limit source is missing or disabled.",
      });
    }
    const version = credentialVersion(input.sourceId);
    const isCurrent = settingsService.getQuotaSettings.pipe(
      Effect.map(
        (current) =>
          sameConfig(config, current.settings.usageLimitSources[input.sourceId]) &&
          current.credentialVersion(input.sourceId) === version,
      ),
      Effect.orElseSucceed(() => false),
    );
    const managementKey = yield* readManagementKey(input.sourceId, config);
    if (managementKey.length === 0) {
      return yield* new UsageLimitSourceError({ detail: missingManagementKey(config) });
    }
    const endpoint = canonicalCpaManagementEndpoint(config.url);
    const coordinatorKey = `cpa:${endpoint ?? input.sourceId}:${input.accountId}`;
    let lastWarning: string | undefined;
    const outcome = yield* resetCreditCoordinator
      .redeem(coordinatorKey, () =>
        Effect.gen(function* () {
          lastWarning = undefined;
          const consumed = yield* api
            .consume(
              {
                url: config.url,
                managementKey,
                allowedProviders: config.allowedProviders,
                isCurrent,
              },
              input.accountId,
              input.creditId,
            )
            .pipe(
              Effect.tap((outcome) => {
                if (outcome.outcome !== "reset" && outcome.outcome !== "alreadyRedeemed")
                  return Effect.void;
                return settingsService
                  .withQuotaSettingsSnapshot(
                    Effect.fnUntraced(function* (current) {
                      yield* syncGenerations(current);
                      if (
                        !sameConfig(config, current.settings.usageLimitSources[input.sourceId]) ||
                        current.credentialVersion(input.sourceId) !== version
                      )
                        return;
                      for (const [id, generation] of generations) {
                        if (
                          id === input.sourceId ||
                          (endpoint !== undefined &&
                            generation.config.kind === "cliproxy" &&
                            canonicalCpaManagementEndpoint(generation.config.url) === endpoint)
                        ) {
                          generations.set(id, { ...generation, retired: Deferred.makeUnsafe() });
                          yield* Deferred.succeed(generation.retired, undefined);
                        }
                      }
                      const previous = yield* Ref.get(stateRef);
                      const seat = previous
                        .find(({ id }) => id === input.sourceId)
                        ?.accounts.find(({ id }) => id === input.accountId);
                      const redeemed = (account: UsageLimitSourceSnapshot["accounts"][number]) =>
                        account.driver === "codex" &&
                        (seat === undefined ||
                          account.id === input.accountId ||
                          (seat.workspaceId !== undefined &&
                            seat.workspaceId === account.workspaceId) ||
                          (seat.email !== undefined && seat.email === account.email));
                      yield* publish(
                        previous.map((source) =>
                          source.id === input.sourceId ||
                          (endpoint !== undefined && source.endpoint === endpoint)
                            ? {
                                ...source,
                                accounts: source.accounts.map((account) => {
                                  if (!redeemed(account)) return account;
                                  const { lastKnownLimits: _stale, ...current } = account;
                                  return {
                                    ...current,
                                    usageLimits: {
                                      checkedAt: account.usageLimits.checkedAt,
                                      windows: [],
                                      unavailable: { reason: "probeFailed" },
                                    },
                                  };
                                }),
                                ...(source.staleAccounts === undefined
                                  ? {}
                                  : {
                                      staleAccounts: source.staleAccounts.filter(
                                        (account) => !redeemed(account),
                                      ),
                                    }),
                              }
                            : source,
                        ),
                      );
                    }),
                  )
                  .pipe(Effect.ignore);
              }),
              Effect.uninterruptible,
            );
          lastWarning = consumed.warning;
          return consumed.outcome;
        }),
      )
      .pipe(
        Effect.catchTags({
          PlatformError: () =>
            Effect.fail(
              new UsageLimitSourceError({
                detail: "Could not coordinate the reset-credit redemption.",
              }),
            ),
        }),
      );
    const result: ProviderConsumeResetCreditResult = {
      outcome,
      ...(lastWarning === undefined ? {} : { warning: lastWarning }),
    };
    if (yield* isCurrent) {
      yield* endpoint === undefined ? refreshSource(input.sourceId) : refreshEndpoint(endpoint);
    }
    return result;
  });

  yield* settingsChanges.pipe(
    Stream.runForEach(
      Effect.fnUntraced(function* () {
        yield* settingsService.withQuotaSettingsSnapshot(syncGenerations).pipe(Effect.ignore);
        const cachedIds = new Set(
          (yield* Ref.get(stateRef)).filter((source) => !source.pending).map(({ id }) => id),
        );
        yield* refreshMatching((id) => !cachedIds.has(id)).pipe(Effect.forkIn(scope));
      }),
    ),
    Effect.forkScoped,
  );

  const interval = settingsService.getQuotaSettings.pipe(
    Effect.map(
      ({ settings }) =>
        resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
    ),
    Effect.orElseSucceed(() => DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL),
  );
  yield* Effect.forever(
    interval.pipe(
      Effect.flatMap((wait) => Effect.sleep(Duration.isPositive(wait) ? wait : "60 seconds")),
      Effect.andThen(interval),
      Effect.flatMap((current) =>
        Duration.isPositive(current)
          ? backgroundPolicy.shouldRunScopeWork({ type: "provider-status" })
          : Effect.succeed(false),
      ),
      Effect.flatMap((shouldRun) => (shouldRun ? refresh : Effect.void)),
      Effect.ignoreCause({ log: true }),
    ),
  ).pipe(Effect.forkScoped);

  yield* refresh.pipe(Effect.forkScoped);

  const current = settingsService.withQuotaSettingsSnapshot(syncGenerations).pipe(
    Effect.andThen(Ref.get(stateRef)),
    Effect.orElseSucceed(() => []),
  );
  return {
    current,
    consumeResetCredit,
    refresh,
    refreshSource,
    get streamChanges() {
      return Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          const snapshot = yield* current;
          return Stream.concat(Stream.make(snapshot), Stream.fromSubscription(subscription)).pipe(
            Stream.changes,
          );
        }),
      );
    },
  } satisfies UsageLimitSources["Service"];
});

export const layer = Layer.effect(UsageLimitSources, make).pipe(
  Layer.provide(SecretResolverLayer.layer),
);

/** A hub returns a usage limit only when every account it routes the model to is spent. */
export function hubPoolResetAt(
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  driver: ProviderDriverKind,
  model: string | null,
  now: number,
): string | null {
  if (sources.some((source) => hubHasUnreadRoutes(source, model))) return null;
  let earliest: number | null = null;
  const routes = hubRoutes(sources, driver, model);
  for (const account of sources.flatMap((source) => source.accounts).filter(routes)) {
    // An unread account may be the one still blocked, so its refill is unknown.
    if (account.usageLimits.unavailable) return null;
    const spent = account.usageLimits.windows.flatMap((window) => {
      if (window.usedPercent < 100 || !windowLimitsModel(window, model)) return [];
      const reset = Date.parse(window.resetsAt ?? "");
      return reset <= now ? [] : [reset];
    });
    if (spent.length === 0) return null;
    if (spent.some((reset) => !Number.isFinite(reset))) continue;
    const recoversAt = Math.max(...spent);
    earliest = earliest === null ? recoversAt : Math.min(earliest, recoversAt);
  }
  return earliest === null ? null : DateTime.formatIso(DateTime.makeUnsafe(earliest));
}

export class UsageLimitResetFallback extends Context.Reference<{
  readonly resetAt: (
    driver: ProviderDriverKind,
    endpoint: string,
    model: string | null,
    instanceId?: ProviderInstanceId,
  ) => Effect.Effect<string | null>;
}>("t3/usage/UsageLimitResetFallback", {
  defaultValue: () => ({ resetAt: () => Effect.succeed(null) }),
}) {}

export const layerResetFallback = Layer.effect(
  UsageLimitResetFallback,
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources;
    const settings = yield* Settings.ServerSettingsService;
    return {
      resetAt: Effect.fn("UsageLimitResetFallback.resetAt")(
        function* (driver, endpoint, model, instanceId) {
          const sourceId = settings.getQuotaSettings.pipe(
            Effect.map(({ settings: current }) =>
              resolveLinkedQuotaSourceId(current, driver, endpoint, instanceId),
            ),
            Effect.orElseSucceed(() => undefined),
          );
          const id = yield* sourceId;
          if (id === undefined) return null;
          // The pool usually ran out after the last poll, so the cached accounts still show room.
          yield* sources.refreshSource(id).pipe(Effect.timeout("5 seconds"), Effect.ignore);
          if ((yield* sourceId) !== id) return null;
          return hubPoolResetAt(
            (yield* sources.current).filter((source) => source.id === id),
            driver,
            model,
            DateTime.toEpochMillis(yield* DateTime.now),
          );
        },
      ),
    };
  }),
);
