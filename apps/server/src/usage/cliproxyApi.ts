import {
  ForwardCompatibleArray,
  ForwardCompatibleOptional,
  ProviderDriverKind,
  UsageLimitSourceError,
  type ProviderConsumeResetCreditResult,
  type ServerProviderUsageWindow,
  type UsageLimitSourceAccount,
  type UsageLimitSourceConfig,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import {
  GROK_USAGE_URL,
  GrokUsageResponse,
  grokUsageResponseToLimits,
} from "@t3tools/provider-grok/server";
import { codexPlanLabel } from "../provider/CodexProvider.ts";
import { codexRateLimitsToLimits } from "../provider/codexUsageLimits.ts";
import { claudeUsageResponseToLimits } from "../provider/claudeUsageLimits.ts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { canReadCpaQuota } from "./quotaPolicy.ts";
import { canonicalCpaManagementEndpoint } from "@t3tools/shared/usageLimits";

/** A hub with its management key already read from wherever the setting keeps it. */
export interface CliproxyHub {
  readonly url: UsageLimitSourceConfig["url"];
  readonly managementKey: string;
  readonly allowedProviders?: UsageLimitSourceConfig["allowedProviders"];
  readonly isCurrent?: Effect.Effect<boolean>;
}

const QuotaSignalValue = Schema.Union([Schema.String, Schema.Number, Schema.Boolean]);
const QuotaObservation = Schema.Struct({
  observed_at: ForwardCompatibleOptional(Schema.String),
  signals: ForwardCompatibleOptional(Schema.Record(Schema.String, QuotaSignalValue)),
});
const AuthFileQuota = {
  quota: ForwardCompatibleOptional(QuotaObservation),
  model_quotas: ForwardCompatibleOptional(Schema.Record(Schema.String, QuotaObservation)),
};
const AuthFile = Schema.Struct({
  id: Schema.String,
  auth_index: Schema.String,
  provider: Schema.String,
  name: ForwardCompatibleOptional(Schema.String),
  supports_quota: ForwardCompatibleOptional(Schema.Boolean),
  quota_provider: ForwardCompatibleOptional(Schema.String),
  unavailable: ForwardCompatibleOptional(Schema.Boolean),
  status: ForwardCompatibleOptional(Schema.String),
  next_retry_after: ForwardCompatibleOptional(Schema.Union([Schema.String, Schema.Number])),
  weight: ForwardCompatibleOptional(Schema.Number),
  recent_requests: ForwardCompatibleOptional(Schema.Number),
  ...AuthFileQuota,
  email: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
  id_token: Schema.optional(
    Schema.Struct({
      chatgpt_account_id: Schema.optional(Schema.String),
      chatgpt_plan_type: Schema.optional(Schema.String),
      plan_type: Schema.optional(Schema.String),
    }),
  ),
});
const AuthFiles = Schema.Struct({ files: Schema.Array(AuthFile) });
const AuthFileRefresh = Schema.Struct({
  ok: Schema.optional(Schema.Boolean),
  auth: Schema.optional(
    Schema.Struct({
      ...AuthFileQuota,
      // The v0 refresh endpoint returns runtime auth state, including quota nested under model_states.
      model_states: ForwardCompatibleOptional(
        Schema.Record(Schema.String, Schema.Struct({ quota: AuthFileQuota.quota })),
      ),
    }),
  ),
});
const QuotaFetch = Schema.Struct({
  subscription: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        plan: Schema.optional(Schema.String),
        tier: Schema.optional(Schema.String),
        tierName: Schema.optional(Schema.String),
        tier_name: Schema.optional(Schema.String),
      }),
    ),
  ),
  groups: Schema.optional(
    ForwardCompatibleArray(
      Schema.Struct({
        displayName: Schema.optional(Schema.String),
        display_name: Schema.optional(Schema.String),
        buckets: Schema.optional(
          ForwardCompatibleArray(
            Schema.Struct({
              window: Schema.optional(Schema.String),
              remainingFraction: Schema.optional(Schema.NullOr(Schema.Number)),
              remaining_fraction: Schema.optional(Schema.NullOr(Schema.Number)),
              resetTime: Schema.optional(Schema.String),
              reset_time: Schema.optional(Schema.String),
              description: Schema.optional(Schema.String),
            }),
          ),
        ),
      }),
    ),
  ),
});
const AuthFileModels = Schema.Struct({
  models: Schema.Array(Schema.Struct({ id: Schema.String })),
});
const ApiResponse = Schema.Struct({ status_code: Schema.Number, body: Schema.String });
const isResetDelay = Schema.is(Schema.Int.check(Schema.isGreaterThan(0)));
const CodexWindow = Schema.Struct({
  used_percent: Schema.Number,
  reset_at: Schema.optional(Schema.NullOr(Schema.Number)),
  reset_after_seconds: Schema.optional(Schema.Unknown),
  limit_window_seconds: Schema.optional(Schema.Number),
});
const CodexUsage = Schema.Struct({
  plan_type: Schema.optional(Schema.String),
  rate_limit: Schema.NullOr(
    Schema.Struct({
      primary_window: Schema.optional(Schema.NullOr(CodexWindow)),
      secondary_window: Schema.optional(Schema.NullOr(CodexWindow)),
    }),
  ),
});
// The usage endpoint can report a window without a utilization, as the CLI's own schema allows.
const ClaudeWindow = Schema.Struct({
  utilization: Schema.NullOr(Schema.Number),
  resets_at: Schema.NullOr(Schema.String),
});
const ClaudeUsage = Schema.Struct({
  five_hour: Schema.optional(Schema.NullOr(ClaudeWindow)),
  seven_day: Schema.optional(Schema.NullOr(ClaudeWindow)),
  spend: Schema.optional(Schema.Unknown),
  extra_usage: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        is_enabled: Schema.Boolean,
        monthly_limit: Schema.NullOr(Schema.Number),
        used_credits: Schema.NullOr(Schema.Number),
        utilization: Schema.NullOr(Schema.Number),
      }),
    ),
  ),
  limits: Schema.optional(
    Schema.Array(
      Schema.Struct({
        kind: Schema.String,
        percent: Schema.optional(Schema.NullOr(Schema.Number)),
        resets_at: Schema.optional(Schema.NullOr(Schema.String)),
        scope: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              model: Schema.optional(Schema.NullOr(Schema.Struct({ display_name: Schema.String }))),
            }),
          ),
        ),
      }),
    ),
  ),
});
const CreditList = Schema.Struct({
  credits: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      status: Schema.String,
      reset_type: Schema.String,
      expires_at: Schema.String,
    }),
  ),
});

const decodeAuthFiles = Schema.decodeUnknownEffect(AuthFiles);
const decodeAuthFileRefresh = Schema.decodeUnknownEffect(AuthFileRefresh);
const decodeQuotaFetch = Schema.decodeUnknownEffect(QuotaFetch);
const decodeFiniteNumber = Schema.decodeUnknownOption(Schema.FiniteFromString);
const decodeAuthFileModels = Schema.decodeUnknownEffect(AuthFileModels);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeApiResponse = Schema.decodeUnknownEffect(ApiResponse);
const decodeCreditList = Schema.decodeUnknownEffect(Schema.fromJsonString(CreditList));
const decodeClaudeUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(ClaudeUsage));
const decodeCodexUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(CodexUsage));
const decodeGrokUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(GrokUsageResponse));
const isUsageLimitSourceError = Schema.is(UsageLimitSourceError);

// Extra CAs can fix untrusted chains; expiry/hostname failures report codes only.
const UNTRUSTED_CERTIFICATE_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

// fetch wraps Node error codes in generic TypeErrors.
const nodeErrorCode = (cause: unknown) => {
  for (let error = cause, depth = 0; error instanceof Error && depth < 3; depth += 1) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code)) return code;
    error = error.cause;
  }
  return undefined;
};

// Hub responses can contain credentials; expose only failure kind, HTTP status or Node code.
const describeManagementFailure = (error: unknown) => {
  if (Cause.isTimeoutError(error)) return "The hub did not answer within 15 seconds.";
  if (HttpClientError.isHttpClientError(error)) {
    const reason = error.reason;
    if (reason._tag === "StatusCodeError") {
      if (reason.response.status >= 300 && reason.response.status < 400) {
        return "The hub management endpoint redirected the request.";
      }
      return `The hub answered with HTTP ${reason.response.status}.`;
    }
    const code = reason._tag === "TransportError" ? nodeErrorCode(reason.cause) : undefined;
    if (code !== undefined && UNTRUSTED_CERTIFICATE_CODES.has(code)) {
      return `The hub's TLS certificate is not trusted (${code}). If it comes from a private CA, add that CA to NODE_EXTRA_CA_CERTS.`;
    }
    if (code !== undefined) return `The hub request failed (${code}).`;
  }
  return "The hub management request failed.";
};
const decodeConsumeResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      code: Schema.Literals(["reset", "nothing_to_reset", "no_credit", "already_redeemed"]),
    }),
  ),
);

const CODEX_BASE = "https://chatgpt.com/backend-api/wham";
const CREDIT_URL = `${CODEX_BASE}/rate-limit-reset-credits`;

const CREDIT_REDEEM_NAMESPACE = new Uint8Array([
  0x6f, 0x1c, 0x2a, 0x9e, 0x2d, 0x4b, 0x4c, 0x1e, 0x9a, 0x7f, 0x3b, 0x8d, 0x5e, 0x0c, 0x1a, 0x42,
]);

// UUIDv5 per account and credit also deduplicates retries across zxcz Code environments.
const creditRedeemRequestId = Effect.fn("CliproxyApi.creditRedeemRequestId")(function* (
  accountId: string,
  creditId: string,
) {
  const digest = yield* Digest.Digest;
  const name = new TextEncoder().encode(`${accountId}:${creditId}`);
  const input = new Uint8Array(CREDIT_REDEEM_NAMESPACE.length + name.length);
  input.set(CREDIT_REDEEM_NAMESPACE);
  input.set(name, CREDIT_REDEEM_NAMESPACE.length);
  const bytes = (yield* digest.digest(Digest.sha1, input).pipe(Effect.orDie)).slice(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Hex.encode(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
});

type AuthFile = typeof AuthFile.Type;
/** Sends one upstream request with the account's token, as GET or as a JSON POST of `data`. */
type HubCall = (
  url: string,
  data?: unknown,
) => Effect.Effect<string, UsageLimitSourceError | Schema.SchemaError>;
type HubReading = Omit<UsageLimitSourceAccount, "id" | "driver">;
interface HubProvider {
  readonly driver: ProviderDriverKind;
  readonly header: (account: AuthFile) => Record<string, string>;
  readonly read: (input: {
    readonly account: AuthFile;
    readonly call: HubCall;
    readonly checkedAt: string;
  }) => Effect.Effect<HubReading, UsageLimitSourceError | Schema.SchemaError>;
}

const listedIdentity = (account: AuthFile) => ({
  ...(account.email ? { email: account.email } : {}),
  ...(account.id_token?.chatgpt_account_id?.trim()
    ? { workspaceId: account.id_token.chatgpt_account_id.trim() }
    : {}),
});

const DEVIN_WINDOWS = [
  { id: "daily", label: "Daily", kind: "session", windowDurationMins: 1440 },
  { id: "weekly", label: "Weekly", kind: "weekly", windowDurationMins: 10080 },
] as const;
const CPA_QUOTA_MAX_AGE_MS = 120_000;
const CPA_QUOTA_REQUEST_MS = 3_500;
const CPA_QUOTA_BATCH_MS = 7_000;

function validReset(resetsAt: string | undefined) {
  return resetsAt && Number.isFinite(Date.parse(resetsAt)) ? { resetsAt } : {};
}

function usagePercent(value: string | undefined, remaining: boolean) {
  const number = value?.trim().replace(/%$/, "").trim();
  if (!number) return undefined;
  return Option.getOrUndefined(
    Option.map(
      decodeFiniteNumber(number),
      (percent) => Math.round(clampPercent(remaining ? 100 - percent : percent) * 10) / 10,
    ),
  );
}

function quotaWindowKind(name: string): ServerProviderUsageWindow["kind"] {
  const words = name.toLowerCase().replace(/[_-]/g, " ");
  if (/\b(?:weekly|7\s*(?:d|days?))\b/.test(words)) return "weekly";
  if (/\b(?:monthly|30\s*(?:d|days?))\b/.test(words)) return "monthly";
  if (/\b(?:daily|short|session|\d+\s*(?:h|hours?)|1\s*(?:d|days?))\b/.test(words)) {
    return "session";
  }
  return "other";
}

const MAX_JS_DATE_MS = 8_640_000_000_000_000;

function parseCpaNextRetryAfterIso(value: string | number | undefined): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    // CPA may report Unix seconds (< 1e12) or epoch milliseconds.
    const ms = value < 1_000_000_000_000 ? value * 1_000 : value;
    if (Math.abs(ms) > MAX_JS_DATE_MS) return undefined;
    return Option.match(DateTime.make(ms), {
      onNone: () => undefined,
      onSome: (dt) => DateTime.formatIso(dt),
    });
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms) || Math.abs(ms) > MAX_JS_DATE_MS) return undefined;
    return Option.match(DateTime.make(ms), {
      onNone: () => undefined,
      onSome: (dt) => DateTime.formatIso(dt),
    });
  }
  return undefined;
}

const CPA_UNAVAILABLE_STATUSES = new Set([
  "unavailable",
  "cooldown",
  "rate_limited",
  "exhausted",
  "disabled",
  "error",
]);

export interface CpaAuthFileHealth {
  readonly unavailable: boolean;
  readonly status?: string | undefined;
  readonly nextRetryAfter?: string | undefined;
  readonly weight?: number | undefined;
  readonly recentRequests?: number | undefined;
}

export function extractCpaAuthFileHealth(
  account: Pick<
    AuthFile,
    "unavailable" | "status" | "next_retry_after" | "weight" | "recent_requests"
  >,
): CpaAuthFileHealth {
  const status = account.status?.trim().toLowerCase() || undefined;
  const nextRetryAfter = parseCpaNextRetryAfterIso(account.next_retry_after);
  const unavailable =
    account.unavailable === true || (status !== undefined && CPA_UNAVAILABLE_STATUSES.has(status));
  return {
    unavailable,
    ...(status === undefined ? {} : { status }),
    ...(nextRetryAfter === undefined ? {} : { nextRetryAfter }),
    ...(typeof account.weight === "number" && Number.isFinite(account.weight)
      ? { weight: account.weight }
      : {}),
    ...(typeof account.recent_requests === "number" && Number.isFinite(account.recent_requests)
      ? { recentRequests: account.recent_requests }
      : {}),
  };
}

function normalizeQuotaSignals(
  signals: Readonly<Record<string, string | number | boolean>> | undefined,
): Record<string, string> {
  if (!signals) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(signals)) {
    out[key] = String(value);
  }
  return out;
}

function signalWindows(
  rawSignals: Readonly<Record<string, string | number | boolean>>,
  devin: boolean,
) {
  const signals = normalizeQuotaSignals(rawSignals);
  const windows: ServerProviderUsageWindow[] = [];
  if (devin) {
    for (const window of DEVIN_WINDOWS) {
      const usedPercent = usagePercent(signals[`${window.id}_quota_remaining_percent`], true);
      if (usedPercent !== undefined) {
        windows.push({
          ...window,
          usedPercent,
          ...validReset(signals[`${window.id}_quota_reset_at`]),
        });
      }
    }
  }
  if (windows.length > 0) return windows;

  const normalized = new Map(
    Object.entries(signals).map(([key, value]) => [
      key.trim().toLowerCase().replaceAll("-", "_"),
      value,
    ]),
  );
  const seen = new Set<string>();
  for (const [key, value] of normalized) {
    const parts = /^(.+)_(remaining|used)_percent$/.exec(key);
    if (!parts?.[1]) continue;
    const id = parts[1].replace(/_quota$/, "");
    const usedPercent = usagePercent(value, parts[2] === "remaining");
    if (!id || usedPercent === undefined || seen.has(id)) continue;
    seen.add(id);
    const label = id.charAt(0).toUpperCase() + id.slice(1).replaceAll("_", " ");
    windows.push({
      id,
      label,
      kind: quotaWindowKind(id),
      usedPercent,
      ...validReset(normalized.get(`${parts[1]}_reset_at`) ?? normalized.get(`${id}_reset_at`)),
    });
  }
  if (windows.length > 0) return windows;

  for (const [key, limitValue] of normalized) {
    const parts = /^(.+)_limit$/.exec(key);
    if (!parts?.[1]) continue;
    const prefix = parts[1];
    const limit = Option.getOrUndefined(decodeFiniteNumber(limitValue.trim()));
    if (limit === undefined || limit <= 0) continue;
    const remaining = Option.getOrUndefined(
      decodeFiniteNumber((normalized.get(`${prefix}_remaining`) ?? "").trim()),
    );
    const used = Option.getOrUndefined(
      decodeFiniteNumber((normalized.get(`${prefix}_used`) ?? "").trim()),
    );
    const fraction =
      remaining !== undefined
        ? 1 - remaining / limit
        : used !== undefined
          ? used / limit
          : undefined;
    if (fraction === undefined || !Number.isFinite(fraction)) continue;
    const id = prefix.replace(/_quota$/, "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = id.charAt(0).toUpperCase() + id.slice(1).replaceAll("_", " ");
    windows.push({
      id,
      label,
      kind: quotaWindowKind(id),
      usedPercent: Math.round(clampPercent(fraction * 100) * 10) / 10,
      ...validReset(normalized.get(`${prefix}_reset_at`) ?? normalized.get(`${id}_reset_at`)),
    });
  }
  return windows;
}

function observedQuota(account: Pick<AuthFile, "quota" | "model_quotas">, devin: boolean) {
  const topSignals = normalizeQuotaSignals(account.quota?.signals);
  const plan = topSignals.plan?.trim() || undefined;
  const windows = signalWindows(topSignals, devin);
  if (windows.length > 0) {
    return {
      plan,
      windows,
      observedAt: account.quota?.observed_at,
      scopedModels: [] as string[],
    };
  }

  const parsedModels = Object.entries(account.model_quotas ?? {}).map(([modelName, quota]) => ({
    modelName,
    quota,
    signals: normalizeQuotaSignals(quota.signals),
    observedMs: Date.parse(quota.observed_at ?? "") || 0,
    windows: signalWindows(quota.signals ?? {}, devin),
  }));
  parsedModels.sort((a, b) => b.observedMs - a.observedMs);
  const withWindows = parsedModels.filter((entry) => entry.windows.length > 0);
  const newest = withWindows[0];
  if (newest) {
    return {
      plan: plan ?? withWindows.map((entry) => entry.signals.plan?.trim()).find(Boolean),
      windows: withWindows.flatMap((entry) =>
        entry.windows.map((window) => ({
          ...window,
          ...(withWindows.length > 1 ? { id: `${window.id}:${entry.modelName}` } : {}),
          modelIds: [entry.modelName],
        })),
      ),
      observedAt: newest.quota.observed_at ?? account.quota?.observed_at,
      scopedModels: withWindows.map((entry) => entry.modelName),
    };
  }
  return {
    plan,
    windows,
    observedAt: account.quota?.observed_at,
    scopedModels: [] as string[],
  };
}

function fetchedQuota(quota: typeof QuotaFetch.Type) {
  const windows: ServerProviderUsageWindow[] = [];
  const counts = new Map<string, number>();
  for (const group of quota.groups ?? []) {
    const name = group.displayName?.trim() || group.display_name?.trim();
    for (const bucket of group.buckets ?? []) {
      const fraction = bucket.remainingFraction ?? bucket.remaining_fraction;
      if (fraction === undefined || fraction === null || !Number.isFinite(fraction)) continue;
      const period = bucket.window?.trim() || bucket.description?.trim();
      const label = [name, period].filter(Boolean).join(" · ") || "Quota";
      const key = [name, period].filter(Boolean).join(":").toLowerCase() || "quota";
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      windows.push({
        id: count === 1 ? key : `${key}:${count}`,
        label,
        kind: quotaWindowKind(period ?? name ?? ""),
        usedPercent: Math.round((1 - Math.max(0, Math.min(1, fraction))) * 1000) / 10,
        ...validReset(bucket.resetTime ?? bucket.reset_time),
      });
    }
  }
  const { plan, tier, tierName, tier_name } = quota.subscription ?? {};
  return { plan: plan?.trim() || tier?.trim() || tierName?.trim() || tier_name?.trim(), windows };
}

function inferQuotaDriver(account: AuthFile, models: readonly string[] | undefined) {
  if (account.provider === "antigravity") return ProviderDriverKind.make("antigravity");
  for (const name of [
    account.quota_provider ?? "",
    ...(models ?? []),
    ...Object.keys(account.model_quotas ?? {}),
    account.provider,
  ]) {
    const model = name.split("/").at(-1)?.trim().toLowerCase() ?? "";
    if (/^(?:claude|claudeagent|anthropic)(?:[-_]|$)/.test(model) || model === "devin") {
      return ProviderDriverKind.make("claudeAgent");
    }
    if (/^(?:gpt|o[134]|codex|openai)(?:[-_.]|$)/.test(model)) {
      return ProviderDriverKind.make("codex");
    }
    if (/^(?:grok|xai)(?:[-_]|$)/.test(model)) return ProviderDriverKind.make("grok");
    if (/^(?:gemini|antigravity)(?:[-_]|$)/.test(model)) {
      return ProviderDriverKind.make("antigravity");
    }
  }
  return undefined;
}

const credits = Effect.fn("CliproxyApi.credits")(function* (call: HubCall) {
  const response = yield* decodeCreditList(yield* call(CREDIT_URL));
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  return response.credits
    .filter(
      (credit) =>
        credit.reset_type === "codex_rate_limits" &&
        credit.status === "available" &&
        Date.parse(credit.expires_at) > now,
    )
    .toSorted((a, b) => Date.parse(a.expires_at) - Date.parse(b.expires_at));
});

const CODEX_HUB: HubProvider = {
  driver: ProviderDriverKind.make("codex"),
  header: (account) => ({
    Authorization: "Bearer $TOKEN$",
    "Content-Type": "application/json",
    "OpenAI-Beta": "codex-1",
    Originator: "Codex Desktop",
    ...(account.id_token?.chatgpt_account_id
      ? { "Chatgpt-Account-Id": account.id_token.chatgpt_account_id }
      : {}),
  }),
  read: Effect.fnUntraced(function* ({ account, call, checkedAt }) {
    const [[usage, receivedAtMs], available] = yield* Effect.all(
      [
        call(`${CODEX_BASE}/usage`).pipe(
          Effect.flatMap(decodeCodexUsage),
          Effect.zip(Clock.currentTimeMillis),
        ),
        credits(call).pipe(
          Effect.timeoutOption("8 seconds"),
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        ),
      ],
      { concurrency: 2 },
    );
    const toWindow = (window: typeof CodexWindow.Type | null | undefined) =>
      window
        ? {
            usedPercent: window.used_percent,
            resetsAt:
              window.reset_at ??
              (isResetDelay(window.reset_after_seconds)
                ? receivedAtMs / 1000 + window.reset_after_seconds
                : null),
            ...(window.limit_window_seconds === undefined
              ? {}
              : { windowDurationMins: window.limit_window_seconds / 60 }),
          }
        : null;
    const next = available?.[0];
    const planType =
      usage.plan_type ?? account.id_token?.plan_type ?? account.id_token?.chatgpt_plan_type;
    return {
      ...listedIdentity(account),
      plan: codexPlanLabel(planType),
      usageLimits: {
        ...codexRateLimitsToLimits({
          checkedAt,
          snapshot: {
            planType: planType ?? null,
            primary: toWindow(usage.rate_limit?.primary_window),
            secondary: toWindow(usage.rate_limit?.secondary_window),
          },
        }),
        ...(available
          ? {
              resetCredits: {
                availableCount: available.length,
                ...(next
                  ? {
                      nextCreditId: next.id,
                      nextExpiresAt: DateTime.formatIso(DateTime.makeUnsafe(next.expires_at)),
                    }
                  : {}),
              },
            }
          : {}),
      },
    };
  }),
};

const GROK_CLI_VERSION = "1.0.77";

// Adapters that read upstream quota directly through the hub's api-call endpoint.
const HUB_PROVIDERS = new Map<string, HubProvider>([
  ["codex", CODEX_HUB],
  [
    "claude",
    {
      driver: ProviderDriverKind.make("claudeAgent"),
      header: () => ({
        Authorization: "Bearer $TOKEN$",
        "anthropic-beta": "oauth-2025-04-20",
        // The OAuth usage endpoint can return 429 without a Claude Code user agent.
        "User-Agent": "claude-code/2.1.273",
      }),
      read: Effect.fnUntraced(function* ({ account, call, checkedAt }) {
        const usage = yield* decodeClaudeUsage(
          yield* call("https://api.anthropic.com/api/oauth/usage"),
        );
        const model_scoped = (usage.limits ?? []).flatMap((limit) =>
          limit.kind === "weekly_scoped" && limit.scope?.model && typeof limit.percent === "number"
            ? [
                {
                  display_name: limit.scope.model.display_name,
                  utilization: limit.percent,
                  resets_at: limit.resets_at ?? null,
                },
              ]
            : [],
        );
        const rateLimits = {
          five_hour: usage.five_hour ?? null,
          seven_day: usage.seven_day ?? null,
          model_scoped,
          spend: usage.spend,
          extra_usage: usage.extra_usage ?? null,
        };
        return {
          ...listedIdentity(account),
          plan: "Claude Subscription",
          usageLimits: claudeUsageResponseToLimits({
            checkedAt,
            response: { rate_limits_available: true, rate_limits: rateLimits },
          }).limits,
        };
      }),
    },
  ],
  [
    "xai",
    {
      driver: ProviderDriverKind.make("grok"),
      header: () => ({
        Authorization: "Bearer $TOKEN$",
        "x-xai-token-auth": "xai-grok-cli",
        "x-grok-client-version": GROK_CLI_VERSION,
        "User-Agent": `grok-cli/${GROK_CLI_VERSION}`,
      }),
      read: Effect.fnUntraced(function* ({ account, call, checkedAt }) {
        const usage = yield* decodeGrokUsage(yield* call(GROK_USAGE_URL));
        return {
          ...listedIdentity(account),
          usageLimits: grokUsageResponseToLimits(usage, checkedAt),
        };
      }),
    },
  ],
]);

export const makeCliproxyApi = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;

  const management = Effect.fn("CliproxyApi.management")(function* (
    hub: CliproxyHub,
    path: string,
    body?: unknown,
  ) {
    if (!(yield* hub.isCurrent ?? Effect.succeed(true))) {
      return yield* new UsageLimitSourceError({ detail: "The hub configuration changed." });
    }
    const base = canonicalCpaManagementEndpoint(hub.url);
    if (base === undefined) {
      return yield* new UsageLimitSourceError({ detail: "The hub URL is not valid." });
    }
    const url = new URL(`v0/management/${path}`, `${base}/`).toString();
    const request = (
      body === undefined ? HttpClientRequest.get(url) : HttpClientRequest.post(url)
    ).pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${hub.managementKey}`));
    const response = yield* client
      .execute(body === undefined ? request : request.pipe(HttpClientRequest.bodyJsonUnsafe(body)))
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.json),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.timeout("15 seconds"),
        Effect.mapError(
          (error) => new UsageLimitSourceError({ detail: describeManagementFailure(error) }),
        ),
      );
    return response;
  });

  const authFiles = Effect.fn("CliproxyApi.authFiles")(function* (hub: CliproxyHub) {
    const response = yield* management(hub, "auth-files");
    return (yield* decodeAuthFiles(response)).files;
  });

  const routedModels = Effect.fn("CliproxyApi.routedModels")(
    function* (hub: CliproxyHub, account: AuthFile) {
      const response = yield* management(
        hub,
        `auth-files/models?name=${encodeURIComponent(account.id)}`,
      );
      return (yield* decodeAuthFileModels(response)).models.flatMap(({ id }) =>
        id.trim() ? [id.trim()] : [],
      );
    },
    // Older hubs lack this endpoint. An unknown list is distinct from an empty one.
    (effect) =>
      effect.pipe(
        Effect.timeout("2 seconds"),
        Effect.orElseSucceed(() => null),
      ),
  );

  const apiCall = Effect.fn("CliproxyApi.apiCall")(function* (
    hub: CliproxyHub,
    account: AuthFile,
    header: Record<string, string>,
    url: string,
    data?: unknown,
  ) {
    const provider = HUB_PROVIDERS.get(account.provider);
    if (!provider || !canReadCpaQuota(hub, provider.driver)) {
      return yield* new UsageLimitSourceError({
        detail: "Quota reads are disabled for this provider.",
      });
    }
    const raw = yield* management(hub, "api-call", {
      auth_index: account.auth_index,
      method: data === undefined ? "GET" : "POST",
      url,
      header,
      ...(data === undefined ? {} : { data: yield* encodeJson(data) }),
    });
    const response = yield* decodeApiResponse(raw);
    if (response.status_code < 200 || response.status_code >= 300) {
      return yield* new UsageLimitSourceError({
        detail: `The provider refused the hub request (HTTP ${response.status_code}).`,
      });
    }
    return response.body;
  });

  const readAccount = Effect.fn("CliproxyApi.readAccount")(function* (
    hub: CliproxyHub,
    account: AuthFile,
    provider: HubProvider,
  ) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const call: HubCall = (url, data) => apiCall(hub, account, provider.header(account), url, data);
    const reading = yield* provider.read({ account, call, checkedAt }).pipe(
      Effect.catch((error) =>
        Effect.succeed({
          ...listedIdentity(account),
          usageLimits: makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            // Source-error details are already credential-free (status codes only).
            message: isUsageLimitSourceError(error)
              ? error.detail
              : "The hub could not read this account's usage.",
          }),
        }),
      ),
    );
    return { id: account.id, driver: provider.driver, ...reading };
  });

  const readHubQuota = Effect.fn("CliproxyApi.readHubQuota")(function* (
    hub: CliproxyHub,
    account: AuthFile,
    models: readonly string[] | undefined,
    deadline: number,
  ) {
    const devin = account.provider === "devin";
    let { plan, windows, observedAt, scopedModels } = observedQuota(account, devin);
    const hasHubQuota = devin || account.supports_quota === true || windows.length > 0;
    if (!hasHubQuota) return undefined;
    const driver = inferQuotaDriver(account, models);
    if (driver === undefined || !canReadCpaQuota(hub, driver, hasHubQuota)) return undefined;

    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const parseIso = (value: string | undefined) => {
      const ms = value ? Date.parse(value) : NaN;
      return Number.isFinite(ms)
        ? { ms, iso: DateTime.formatIso(DateTime.makeUnsafe(ms)) }
        : undefined;
    };
    let observedMeta = parseIso(observedAt);
    const hasInvalidTimestamp = observedAt !== undefined && observedMeta === undefined;
    const isExpired = observedMeta !== undefined && nowMs - observedMeta.ms > CPA_QUOTA_MAX_AGE_MS;
    const shouldRefreshDevin =
      devin && (windows.length === 0 || observedMeta === undefined || isExpired);
    const isStale = hasInvalidTimestamp || isExpired || (devin && observedMeta === undefined);
    let refreshedFresh = false;
    const readQuota = Effect.fnUntraced(function* <A>(
      path: string,
      body: Record<string, string>,
      decode: (response: unknown) => Effect.Effect<A, Schema.SchemaError>,
    ) {
      const remaining = deadline - DateTime.toEpochMillis(yield* DateTime.now);
      if (remaining <= 0) return undefined;
      return yield* management(hub, path, body).pipe(
        Effect.flatMap(decode),
        Effect.timeout(Math.min(CPA_QUOTA_REQUEST_MS, remaining)),
        Effect.orElseSucceed(() => undefined),
      );
    });
    if (shouldRefreshDevin) {
      const response = yield* readQuota(
        "auth-files/refresh",
        { name: account.name ?? account.id, auth_index: account.auth_index },
        decodeAuthFileRefresh,
      );
      if (response?.ok !== false && response?.auth) {
        const { quota, model_quotas, model_states } = response.auth;
        const refreshed = observedQuota(
          {
            quota,
            model_quotas:
              model_quotas ??
              Object.fromEntries(
                Object.entries(model_states ?? {}).flatMap(([model, state]) =>
                  state.quota ? [[model, state.quota]] : [],
                ),
              ),
          },
          devin,
        );
        if (refreshed.windows.length > 0) {
          plan = refreshed.plan ?? plan;
          windows = refreshed.windows;
          if (refreshed.scopedModels.length > 0) scopedModels = refreshed.scopedModels;
          observedMeta = parseIso(refreshed.observedAt) ?? {
            ms: nowMs,
            iso: DateTime.formatIso(now),
          };
          refreshedFresh = nowMs - observedMeta.ms <= CPA_QUOTA_MAX_AGE_MS;
        }
      }
    }
    if ((windows.length === 0 || (!refreshedFresh && isStale)) && account.supports_quota === true) {
      const response = yield* readQuota(
        "quota/fetch",
        { auth_index: account.auth_index, provider: account.provider },
        decodeQuotaFetch,
      );
      if (response) {
        const fetched = fetchedQuota(response);
        if (fetched.windows.length > 0) {
          plan = fetched.plan ?? plan;
          windows = fetched.windows;
          observedMeta = { ms: nowMs, iso: DateTime.formatIso(now) };
        }
      }
    }
    if (windows.length === 0) return undefined;
    const issuer = account.provider && account.provider !== driver ? account.provider : undefined;
    return {
      id: account.id,
      driver,
      ...(issuer ? { issuer } : {}),
      ...listedIdentity(account),
      ...(plan ? { plan } : {}),
      ...(scopedModels.length > 0 ? { models: scopedModels } : {}),
      usageLimits: { checkedAt: observedMeta?.iso ?? DateTime.formatIso(now), windows },
    };
  });

  const readAccounts = Effect.fn("CliproxyApi.readAccounts")(function* (
    hub: CliproxyHub,
  ): Effect.fn.Return<
    {
      readonly accounts: ReadonlyArray<UsageLimitSourceAccount>;
      readonly unreadProviders: ReadonlyArray<string>;
      readonly unreadModels?: readonly string[] | null;
      readonly routeCoverageUnknown: boolean;
      readonly routableAccountCount?: number;
      readonly disabledAccountCount: number;
    },
    UsageLimitSourceError
  > {
    const accounts = yield* authFiles(hub).pipe(
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({ detail: "The hub could not list accounts." }),
      ),
    );
    const active = accounts.filter((account) => !account.disabled);
    const models = new Map<AuthFile, readonly string[] | null>();
    const [builtIn] = yield* Effect.all(
      [
        Effect.forEach(
          active,
          (account) => {
            const provider = HUB_PROVIDERS.get(account.provider);
            return provider && canReadCpaQuota(hub, provider.driver)
              ? readAccount(hub, account, provider)
              : Effect.undefined;
          },
          { concurrency: 4 },
        ),
        // Optional route lookups share hub-wide deadlines to leave room for account listing.
        Effect.forEach(
          active,
          (account) =>
            routedModels(hub, account).pipe(
              Effect.tap((list) => Effect.sync(() => models.set(account, list))),
            ),
          { concurrency: 8, discard: true },
        ).pipe(Effect.timeoutOption("2 seconds")),
      ],
      { concurrency: 2 },
    );
    const deadline = DateTime.toEpochMillis(yield* DateTime.now) + CPA_QUOTA_BATCH_MS;
    const hubQuota = yield* Effect.forEach(
      active,
      (account, index) => {
        const builtInReading = builtIn[index];
        const builtInFallbackEligible =
          (builtInReading === undefined || builtInReading.usageLimits.unavailable !== undefined) &&
          (account.supports_quota === true ||
            account.quota !== undefined ||
            account.model_quotas !== undefined);
        return !HUB_PROVIDERS.has(account.provider) || builtInFallbackEligible
          ? readHubQuota(hub, account, models.get(account) ?? undefined, deadline)
          : Effect.undefined;
      },
      { concurrency: 4 },
    );
    const readings = active.map((account, index) => {
      const builtInReading = builtIn[index];
      const base =
        builtInReading && builtInReading.usageLimits.unavailable === undefined
          ? builtInReading
          : (hubQuota[index] ?? builtInReading);
      const health = extractCpaAuthFileHealth(account);
      if (health.unavailable && health.nextRetryAfter !== undefined) {
        const retryMs = Date.parse(health.nextRetryAfter);
        const nowIso = DateTime.formatIso(DateTime.makeUnsafe(deadline - CPA_QUOTA_BATCH_MS));
        if (Number.isFinite(retryMs) && retryMs > deadline - CPA_QUOTA_BATCH_MS) {
          const cooldownWindow: ServerProviderUsageWindow = {
            id: "cpa_cooldown",
            kind: "session",
            label: "Hub Cooldown",
            usedPercent: 100,
            resetsAt: health.nextRetryAfter,
          };
          if (base !== undefined) {
            return {
              ...base,
              usageLimits: {
                ...base.usageLimits,
                windows: [
                  ...base.usageLimits.windows.filter((w) => w.id !== "cpa_cooldown"),
                  cooldownWindow,
                ],
              },
            };
          }
          const inferredDriver = inferQuotaDriver(account, models.get(account) ?? undefined);
          if (inferredDriver !== undefined) {
            return {
              id: account.id,
              driver: inferredDriver,
              ...listedIdentity(account),
              usageLimits: {
                checkedAt: nowIso,
                windows: [cooldownWindow],
              },
            };
          }
        }
      }
      return base;
    });
    const unread = active.filter((_, index) => readings[index] === undefined);
    const unreadProviders = [
      ...new Set(unread.map(({ provider }) => provider.trim()).filter(Boolean)),
    ].toSorted();
    const unreadRoutes = unread.map((account) => models.get(account) ?? null);
    const unreadModels = unreadRoutes.includes(null)
      ? null
      : [...new Set(unreadRoutes.flatMap((models) => models ?? []))].toSorted();
    const routeCoverageUnknown = active.some((account) => models.get(account) == null);
    return {
      accounts: active.flatMap((account, index) => {
        const reading = readings[index];
        if (!reading) return [];
        const listed = models.get(account);
        return [
          listed == null ||
          (listed.length === 0 && "models" in reading && reading.models !== undefined)
            ? reading
            : { ...reading, models: listed },
        ];
      }),
      unreadProviders,
      routeCoverageUnknown,
      disabledAccountCount: accounts.length - active.length,
      ...(routeCoverageUnknown
        ? {}
        : {
            routableAccountCount: active.filter((account) => models.get(account)!.length > 0)
              .length,
          }),
      ...(unread.length > 0 ? { unreadModels } : {}),
    };
  });

  const consume = Effect.fn("CliproxyApi.consume")(function* (
    hub: CliproxyHub,
    accountId: string,
    creditId: string,
  ): Effect.fn.Return<ProviderConsumeResetCreditResult, UsageLimitSourceError> {
    const operation = Effect.gen(function* () {
      if (!canReadCpaQuota(hub, CODEX_HUB.driver)) {
        return yield* new UsageLimitSourceError({
          detail: "Codex quota reads are disabled for this hub.",
        });
      }
      const account = (yield* authFiles(hub)).find((account) => account.id === accountId);
      if (!account || account.disabled || account.provider !== "codex") {
        return yield* new UsageLimitSourceError({
          detail: "The Codex hub account is missing or disabled.",
        });
      }
      const body = yield* apiCall(
        hub,
        account,
        CODEX_HUB.header(account),
        `${CREDIT_URL}/consume`,
        {
          redeem_request_id: yield* creditRedeemRequestId(
            account.id_token?.chatgpt_account_id ?? account.id,
            creditId,
          ).pipe(Effect.provideService(Digest.Digest, digest)),
          credit_id: creditId,
        },
      );
      const response = yield* decodeConsumeResponse(body);
      const outcome = (
        {
          reset: "reset",
          nothing_to_reset: "nothingToReset",
          no_credit: "noCredit",
          already_redeemed: "alreadyRedeemed",
        } as const
      )[response.code];
      if (outcome !== "reset" && outcome !== "alreadyRedeemed") return { outcome };
      const cleared = yield* management(hub, "reset-quota", {
        auth_index: account.auth_index,
      }).pipe(Effect.result);
      return {
        outcome,
        ...(cleared._tag === "Failure"
          ? {
              warning:
                "Credit redeemed, but the hub cooldown could not be cleared. Routing may resume after its cooldown expires.",
            }
          : {}),
      } as const;
    });
    return yield* operation.pipe(
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({
              detail: "The hub returned an unexpected reset-credit response.",
            }),
      ),
    );
  });
  return { readAccounts, consume };
});
