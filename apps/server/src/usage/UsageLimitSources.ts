import * as NodeDns from "node:dns";
import * as NodeNet from "node:net";

import {
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  HttpQuotaResponse,
  type HttpQuotaAccount,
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
import { isBlockedTransitionalOrHostIp, makeControlledFetch } from "../outboundHttp.ts";
import { windowLimitsModel } from "../provider/claudeUsageLimits.ts";
import { makeCliproxyApi } from "./cliproxyApi.ts";
import { canReadCpaQuota, resolveLinkedQuotaSourceId } from "./quotaPolicy.ts";
import { makeQuotaSingleFlight } from "./quotaSingleFlight.ts";

const DAY_MS = 86_400_000;
const OPENAI_BILLING_UNLIMITED_USD = 100_000_000;
const BLOCKED_METADATA_HOSTS = new Set(["metadata.google.internal", "metadata.goog"]);

const OpenAiBillingSubscription = Schema.Struct({
  hard_limit_usd: Schema.optional(Schema.NullOr(Schema.Number)),
  system_hard_limit_usd: Schema.optional(Schema.NullOr(Schema.Number)),
  access_until: Schema.optional(Schema.NullOr(Schema.Number)),
});

const OpenAiBillingUsage = Schema.Struct({
  total_usage: Schema.Number,
});

const decodeHttpQuotaJson = Schema.decodeUnknownEffect(Schema.fromJsonString(HttpQuotaResponse));
const decodeOpenAiBillingSubscriptionJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OpenAiBillingSubscription),
);
const decodeOpenAiBillingUsageJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OpenAiBillingUsage),
);

export class HttpQuotaClient extends Context.Service<HttpQuotaClient, HttpClient.HttpClient>()(
  "t3/usage/UsageLimitSources/HttpQuotaClient",
) {}

export const makeSafeHttpQuotaLookup = (
  resolveAddresses: (
    hostname: string,
    options: NodeDns.LookupAllOptions,
    callback: (err: NodeJS.ErrnoException | null, addresses: Array<NodeDns.LookupAddress>) => void,
  ) => void = (hostname, options, callback) => NodeDns.lookup(hostname, options, callback),
): NodeNet.LookupFunction => {
  return (hostname, lookupOptions, callback) => {
    const host = hostname.toLowerCase().replace(/\.+$/, "");
    if (BLOCKED_METADATA_HOSTS.has(host)) {
      return callback(
        Object.assign(new Error(`${hostname} is a blocked metadata host`), {
          code: "ECONNREFUSED",
        }),
        "",
      );
    }
    const unbracketed = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
    const ipFamily = NodeNet.isIP(unbracketed);
    if (ipFamily !== 0) {
      if (isBlockedMetadataOrUnspecifiedIp(unbracketed)) {
        return callback(
          Object.assign(new Error(`${hostname} is a blocked address`), {
            code: "ECONNREFUSED",
          }),
          "",
        );
      }
      if (lookupOptions.all === true) {
        return callback(null, [{ address: unbracketed, family: ipFamily }]);
      }
      return callback(null, unbracketed, ipFamily);
    }
    resolveAddresses(hostname, { ...lookupOptions, all: true }, (error, addresses) => {
      if (error !== null) return callback(error, "");
      if (
        addresses.length === 0 ||
        addresses.some((entry) => isBlockedMetadataOrUnspecifiedIp(entry.address))
      ) {
        return callback(
          Object.assign(new Error(`${hostname} resolved to a blocked address`), {
            code: "ECONNREFUSED",
          }),
          "",
        );
      }
      if (lookupOptions.all === true) return callback(null, addresses);
      const [first] = addresses;
      return callback(null, first!.address, first!.family);
    });
  };
};

export const makeHttpQuotaClientLayer = (
  lookup: NodeNet.LookupFunction = makeSafeHttpQuotaLookup(),
  options?: { readonly env?: NodeJS.ProcessEnv | undefined },
) =>
  Layer.effect(HttpQuotaClient, HttpClient.HttpClient).pipe(
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(
      Layer.succeed(
        FetchHttpClient.Fetch,
        makeControlledFetch({ lookup, redirect: "error", keepAlive: false, env: options?.env }),
      ),
    ),
  );

export class HttpQuotaHostResolver extends Context.Reference<{
  readonly lookup: (
    hostname: string,
  ) => Effect.Effect<ReadonlyArray<{ readonly address: string }>, UsageLimitSourceError>;
}>("t3/usage/HttpQuotaHostResolver", {
  defaultValue: () => ({
    lookup: (hostname) =>
      Effect.tryPromise({
        try: () => NodeDns.promises.lookup(hostname, { all: true, verbatim: true }),
        catch: () => new UsageLimitSourceError({ detail: "Blocked HTTP quota source URL." }),
      }),
  }),
}) {}

const isBlockedIpv4 = (host: string): boolean => {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  if (octets.some((octet) => Number.isNaN(octet) || octet < 0 || octet > 255)) return false;
  const [a, b] = octets as [number, number, number, number];
  return a === 0 || (a === 169 && b === 254);
};

const isBlockedMetadataOrUnspecifiedIp = (rawAddress: string): boolean => {
  if (isBlockedTransitionalOrHostIp(rawAddress)) return true;
  const zoneIndex = rawAddress.indexOf("%");
  const address = (zoneIndex === -1 ? rawAddress : rawAddress.slice(0, zoneIndex)).toLowerCase();
  const ipType = NodeNet.isIP(address);
  if (ipType === 4) return isBlockedIpv4(address);
  if (ipType !== 6) return false;
  if (address.startsWith("::ffff:")) {
    const mapped = address.slice("::ffff:".length);
    if (isBlockedIpv4(mapped)) return true;
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1]!, 16);
      const lo = Number.parseInt(hexMatch[2]!, 16);
      return isBlockedIpv4(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
    }
  }
  const normalizedGroups = address.split(":").filter((group) => group.length > 0);
  if (
    address === "::" ||
    (normalizedGroups.length > 0 && normalizedGroups.every((group) => /^0+$/.test(group)))
  ) {
    return true;
  }
  const firstHextet = address.split(":")[0] ?? "";
  if (/^[0-9a-f]{1,4}$/.test(firstHextet)) {
    const value = Number.parseInt(firstHextet, 16);
    if ((value & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  }
  return false;
};

const assertSafeHttpQuotaUrl = Effect.fn("UsageLimitSources.assertSafeHttpQuotaUrl")(function* (
  url: URL,
) {
  const rawHost = url.hostname.toLowerCase();
  const host = rawHost.replace(/\.+$/, "");
  if (BLOCKED_METADATA_HOSTS.has(host)) {
    return yield* new UsageLimitSourceError({ detail: "Blocked HTTP quota source URL." });
  }
  const unbracketed = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (NodeNet.isIP(unbracketed) !== 0) {
    if (isBlockedMetadataOrUnspecifiedIp(unbracketed)) {
      return yield* new UsageLimitSourceError({ detail: "Blocked HTTP quota source URL." });
    }
    return;
  }
  const resolver = yield* HttpQuotaHostResolver;
  const resolved = yield* resolver.lookup(host).pipe(
    Effect.timeout("3 seconds"),
    Effect.mapError(() => new UsageLimitSourceError({ detail: "Blocked HTTP quota source URL." })),
  );
  if (
    resolved.length === 0 ||
    resolved.some((entry) => isBlockedMetadataOrUnspecifiedIp(entry.address))
  ) {
    return yield* new UsageLimitSourceError({ detail: "Blocked HTTP quota source URL." });
  }
});

const readBoundedText = Effect.fn("UsageLimitSources.readBoundedText")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  let bytes = 0;
  return yield* response.stream.pipe(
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
});

const decodeHttpQuotaResponse = Effect.fn("UsageLimitSources.decodeHttpQuotaResponse")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  return yield* decodeHttpQuotaJson(yield* readBoundedText(response));
});

function normalizeOpenAiBillingBaseUrl(url: URL): string {
  const path = url.pathname
    .replace(/\/+$/, "")
    .replace(/\/v1\/dashboard\/billing\/(?:subscription|usage)$/i, "")
    .replace(/\/v1$/i, "");
  return `${url.origin}${path}`;
}

function formatUtcDate(epochMs: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(epochMs)).slice(0, 10);
}

function buildOpenAiBillingAccount(input: {
  readonly id: UsageLimitSourceId;
  readonly config: UsageLimitSourceConfig;
  readonly subscription: typeof OpenAiBillingSubscription.Type;
  readonly usage: typeof OpenAiBillingUsage.Type;
  readonly nowMs: number;
}): typeof HttpQuotaAccount.Type | null {
  const rawLimit = input.subscription.hard_limit_usd ?? input.subscription.system_hard_limit_usd;
  if (
    rawLimit === null ||
    rawLimit === undefined ||
    !Number.isFinite(rawLimit) ||
    !Number.isFinite(input.usage.total_usage)
  ) {
    return null;
  }
  const accessUntil = input.subscription.access_until;
  const expired =
    accessUntil !== undefined &&
    accessUntil !== null &&
    Number.isFinite(accessUntil) &&
    accessUntil > 0 &&
    accessUntil * 1000 <= input.nowMs;
  const usedUsd = Math.max(0, input.usage.total_usage / 100);
  const unlimited = rawLimit >= OPENAI_BILLING_UNLIMITED_USD;
  const totalBalanceUsd = Math.max(0, rawLimit);
  const remainingBalanceUsd = expired
    ? 0
    : unlimited
      ? totalBalanceUsd
      : Math.max(0, rawLimit - usedUsd);
  const usedPercent = expired
    ? 100
    : unlimited
      ? 0
      : rawLimit <= 0
        ? 100
        : Math.min(100, Math.max(0, (usedUsd / rawLimit) * 100));
  return {
    id: input.id,
    label: sourceLabel(input.id, input.config),
    ...(input.config.targetInstanceId === undefined
      ? {}
      : { providerInstanceId: input.config.targetInstanceId }),
    ...(unlimited ? {} : { remainingBalanceUsd, totalBalanceUsd }),
    windows: [
      {
        id: "balance",
        kind: "other",
        label: "Balance",
        usedPercent,
      },
    ],
  };
}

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
  const httpQuotaClient = Option.getOrElse(
    yield* Effect.serviceOption(HttpQuotaClient),
    () => http,
  );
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
    lowBalanceThresholdUsd: _lowBalanceThresholdUsd,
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
      if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || url.hash) {
        return { ...base, accounts: [], error: "Invalid HTTP quota source URL." };
      }
      if (config.httpProtocol === "openai_billing" && url.search.length > 0) {
        return { ...base, accounts: [], error: "Invalid HTTP quota source URL." };
      }
      if (
        (typeof config.managementKey !== "string" || config.managementKey === SECRET_REDACTED) &&
        !managementKey
      ) {
        return { ...base, accounts: [], error: "Could not resolve the quota source token." };
      }
      if (config.httpProtocol === "openai_billing" && managementKey.length === 0) {
        return { ...base, accounts: [], error: missingManagementKey(config) };
      }
      const hostCheck = yield* assertSafeHttpQuotaUrl(url).pipe(Effect.result);
      if (hostCheck._tag === "Failure") {
        return { ...base, accounts: [], error: hostCheck.failure.detail };
      }
      if (config.httpProtocol === "openai_billing") {
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const endDate = formatUtcDate(nowMs + DAY_MS);
        const startDate = formatUtcDate(nowMs + DAY_MS - 99 * DAY_MS);
        const billingBase = normalizeOpenAiBillingBaseUrl(url);
        const fetchJson = (targetUrl: string) =>
          httpQuotaClient
            .execute(
              HttpClientRequest.get(targetUrl).pipe(
                HttpClientRequest.setHeader("Accept", "application/json"),
                HttpClientRequest.setHeader("Authorization", `Bearer ${managementKey}`),
              ),
            )
            .pipe(
              Effect.flatMap(HttpClientResponse.filterStatusOk),
              Effect.flatMap(readBoundedText),
              Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
            );
        const result = yield* Effect.all(
          [
            fetchJson(`${billingBase}/v1/dashboard/billing/subscription`).pipe(
              Effect.flatMap(decodeOpenAiBillingSubscriptionJson),
            ),
            fetchJson(
              `${billingBase}/v1/dashboard/billing/usage?start_date=${startDate}&end_date=${endDate}`,
            ).pipe(Effect.flatMap(decodeOpenAiBillingUsageJson)),
          ],
          { concurrency: 2 },
        ).pipe(Effect.timeout("8 seconds"), Effect.result);
        if (result._tag === "Failure") {
          return { ...base, accounts: [], error: "Could not read the HTTP quota source." };
        }
        const [subscription, usage] = result.success;
        const account = buildOpenAiBillingAccount({
          id,
          config,
          subscription,
          usage,
          nowMs,
        });
        return account !== null
          ? { ...base, accounts: [], quotaAccounts: [account] }
          : { ...base, accounts: [], error: "Could not read the HTTP quota source." };
      }
      const request = HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeader("Accept", "application/json"),
      );
      const result = yield* httpQuotaClient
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
  const hasAutoRedeemCliproxySource = settingsService.getQuotaSettings.pipe(
    Effect.map(({ settings }) =>
      Object.values(settings.usageLimitSources).some(
        (config) =>
          config.enabled && config.kind === "cliproxy" && config.autoRedeemResetCredits === true,
      ),
    ),
    Effect.orElseSucceed(() => false),
  );
  const refreshAutoRedeemSources = refreshMatching(
    (_, config) =>
      config.enabled && config.kind === "cliproxy" && config.autoRedeemResetCredits === true,
  );
  yield* Effect.forever(
    interval.pipe(
      Effect.flatMap((wait) => Effect.sleep(Duration.isPositive(wait) ? wait : "60 seconds")),
      Effect.andThen(interval),
      Effect.flatMap((current) =>
        Duration.isPositive(current)
          ? Effect.gen(function* () {
              if (yield* backgroundPolicy.shouldRunScopeWork({ type: "provider-status" })) {
                yield* refresh;
                return;
              }
              if (!(yield* hasAutoRedeemCliproxySource)) return;
              if (yield* backgroundPolicy.shouldRunHostWork) {
                yield* refreshAutoRedeemSources;
              }
            })
          : Effect.void,
      ),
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
  Layer.provide(makeHttpQuotaClientLayer()),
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
