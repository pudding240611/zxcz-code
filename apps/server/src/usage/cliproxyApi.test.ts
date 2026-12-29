import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientResponse } from "effect/http";

import { extractCpaAuthFileHealth, makeCliproxyApi } from "./cliproxyApi.ts";

const config = {
  kind: "cliproxy",
  url: "http://hub.test:8317",
  managementKey: "management-secret",
  enabled: true,
} as const;
const accounts = [
  {
    id: "first.json",
    auth_index: "a",
    provider: "codex",
    email: "first@example.com",
    id_token: { chatgpt_account_id: "account-a" },
  },
  {
    id: "second.json",
    auth_index: "b",
    provider: "codex",
    email: "second@example.com",
    id_token: { chatgpt_account_id: "account-b" },
  },
];
const credit = (id: string, expires_at = "2099-01-01T00:00:00Z") => ({
  id,
  expires_at,
  status: "available",
  reset_type: "codex_rate_limits",
});
const RequestBody = Schema.Struct({
  auth_index: Schema.String,
  name: Schema.optional(Schema.String),
  provider: Schema.optional(Schema.String),
  method: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  header: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  data: Schema.optional(Schema.String),
});
type RequestBody = typeof RequestBody.Type;
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(RequestBody));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
type QuotaObservation = { observed_at?: string; signals?: Record<string, string> };

function fixture(
  options: {
    accounts?: Array<{
      id: string;
      auth_index: string;
      provider: string;
      name?: string;
      email?: string;
      disabled?: boolean;
      project_id?: string;
      id_token?: { chatgpt_account_id: string; plan_type?: string; chatgpt_plan_type?: string };
      supports_quota?: boolean;
      quota_provider?: string;
      quota?: QuotaObservation;
      model_quotas?: Record<string, QuotaObservation>;
      unavailable?: boolean;
      status?: string;
      next_retry_after?: string | number;
      weight?: number;
      recent_requests?: number;
    }>;
    upstream?: (request: RequestBody) => { status: number; body: unknown; delayMs?: number };
    cooldownStatus?: number;
    models?: (name: string) => Response;
    refresh?: (body: RequestBody) => Response;
    fetchQuota?: (body: RequestBody) => Response;
  } = {},
) {
  const requests: Array<{ path: string; body?: RequestBody }> = [];
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      expect(request.headers.authorization).toBe("Bearer management-secret");
      const path = new URL(request.url).pathname;
      const body =
        request.body._tag === "Uint8Array"
          ? decodeRequest(new TextDecoder().decode(request.body.body))
          : undefined;
      requests.push({ path, ...(body ? { body } : {}) });
      if (path.endsWith("/auth-files/models"))
        return HttpClientResponse.fromWeb(
          request,
          options.models?.(new URL(request.url).searchParams.get("name")!) ??
            Response.json({}, { status: 404 }),
        );
      if (path.endsWith("/auth-files"))
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ files: options.accounts ?? accounts }),
        );
      if (path.endsWith("/reset-quota"))
        return HttpClientResponse.fromWeb(
          request,
          Response.json({}, { status: options.cooldownStatus ?? 200 }),
        );
      if (path.endsWith("/auth-files/refresh") && options.refresh)
        return HttpClientResponse.fromWeb(request, options.refresh(body!));
      if (path.endsWith("/quota/fetch") && options.fetchQuota)
        return HttpClientResponse.fromWeb(request, options.fetchQuota(body!));
      expect(path).toMatch(/\/v0\/management\/api-call$/);
      expect(body?.header?.Authorization).toBe("Bearer $TOKEN$");
      const upstream = options.upstream?.(body!) ?? {
        status: 200,
        body: body?.url?.endsWith("/consume")
          ? { code: "reset" }
          : body?.url?.endsWith("/rate-limit-reset-credits")
            ? {
                credits: [
                  credit("later", "2099-02-01T00:00:00Z"),
                  credit("first"),
                  credit("expired", "2000-01-01T00:00:00Z"),
                  { ...credit("used"), status: "redeemed" },
                ],
              }
            : {
                plan_type: "pro",
                rate_limit: {
                  secondary_window: {
                    used_percent: 78,
                    reset_at: 4070908800,
                    reset_after_seconds: 60,
                    limit_window_seconds: 604800,
                  },
                },
              },
      };
      if (upstream.delayMs) yield* Effect.sleep(upstream.delayMs);
      return HttpClientResponse.fromWeb(
        request,
        Response.json({ status_code: upstream.status, body: encodeJson(upstream.body) }),
      );
    }),
  );
  return {
    requests,
    api: makeCliproxyApi.pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.provide(NodeCrypto.layer),
    ),
  };
}

const unreachableHub = (
  fail: (
    request: Parameters<Parameters<typeof HttpClient.make>[0]>[0],
  ) => HttpClientError.HttpClientError,
) =>
  makeCliproxyApi.pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) => Effect.fail(fail(request))),
    ),
    Effect.provide(NodeCrypto.layer),
  );

describe("CLIProxyAPI hub failures", () => {
  it.effect("rejects management redirects without sending the key to the destination", () =>
    Effect.gen(function* () {
      const requests: Array<string> = [];
      const api = yield* makeCliproxyApi.pipe(
        Effect.provide(Layer.merge(FetchHttpClient.layer, NodeCrypto.layer)),
        Effect.provideService(FetchHttpClient.Fetch, (input, init) => {
          requests.push(String(input));
          expect(init?.redirect).toBe("manual");
          return Promise.resolve(Response.redirect("https://unrelated.test/", 302));
        }),
      );
      const failure = yield* Effect.flip(api.readAccounts(config));
      expect(failure.detail).toContain("redirected");
      expect(requests).toEqual([`${config.url}/v0/management/auth-files`]);
    }),
  );
  it.effect("names the TLS code when the hub's certificate is not trusted", () =>
    Effect.gen(function* () {
      const api = yield* unreachableHub(
        (request) =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              // Node's fetch wraps the TLS error, which carries the code, in a generic TypeError.
              cause: new TypeError("fetch failed", {
                cause: Object.assign(new Error("unable to get local issuer certificate"), {
                  code: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
                }),
              }),
            }),
          }),
      );
      const error = yield* Effect.flip(api.readAccounts(config));
      expect(error.detail).toContain("UNABLE_TO_GET_ISSUER_CERT_LOCALLY");
      expect(error.detail).toContain("NODE_EXTRA_CA_CERTS");
    }),
  );

  // regression: #18168 Limits hub failures name their TLS, HTTP, or timeout cause
  it.effect("ignores a transport code that is not a short Node error code", () =>
    Effect.gen(function* () {
      const api = yield* unreachableHub(
        (request) =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause: Object.assign(new Error("odd"), { code: "X".repeat(200) }),
            }),
          }),
      );
      const error = yield* Effect.flip(api.readAccounts(config));
      expect(error.detail).toBe("The hub management request failed.");
    }),
  );

  it.effect("names the status, not the body, when the hub rejects the request", () =>
    Effect.gen(function* () {
      const test = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "management-secret is wrong" }, { status: 401 }),
          ),
        ),
      );
      const api = yield* makeCliproxyApi.pipe(
        Effect.provideService(HttpClient.HttpClient, test),
        Effect.provide(NodeCrypto.layer),
      );
      const error = yield* Effect.flip(api.readAccounts(config));
      expect(error.detail).toContain("401");
      expect(error.detail).not.toContain("management-secret");
    }),
  );
});

describe("CLIProxyAPI built-in management API", () => {
  it.effect("reads only allowed quota adapters and retains excluded model routes", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          accounts[0]!,
          { id: "claude", auth_index: "c", provider: "claude" },
          { id: "antigravity", auth_index: "g", provider: "antigravity" },
        ],
        models: (name) => Response.json({ models: [{ id: `${name}-model` }] }),
      });
      const api = yield* test.api;
      const result = yield* api.readAccounts({
        ...config,
        allowedProviders: [
          ProviderDriverKind.make("codex"),
          ProviderDriverKind.make("antigravity"),
        ],
      });
      expect(result.accounts.map(({ driver }) => driver)).toEqual(["codex"]);
      expect(result.unreadProviders).toEqual(["antigravity", "claude"]);
      expect(result.unreadModels).toEqual(["antigravity-model", "claude-model"]);
      expect(
        test.requests
          .filter(({ path }) => path.endsWith("/api-call"))
          .map(({ body }) => body?.auth_index),
      ).toEqual(["a", "a"]);
    }),
  );
  it.effect(
    "reads both accounts and their earliest unexpired credits without plugin endpoints",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1788710400000);
        const test = fixture();
        const api = yield* test.api;
        const { accounts: result } = yield* api.readAccounts(config);
        expect(result.map((account) => account.usageLimits.resetCredits)).toEqual([
          { availableCount: 2, nextCreditId: "first", nextExpiresAt: "2099-01-01T00:00:00.000Z" },
          { availableCount: 2, nextCreditId: "first", nextExpiresAt: "2099-01-01T00:00:00.000Z" },
        ]);
        expect(result[0]?.usageLimits.windows).toMatchObject([
          {
            id: "secondary",
            usedPercent: 78,
            kind: "weekly",
            resetsAt: "2099-01-01T00:00:00.000Z",
          },
        ]);
        const calls = test.requests.filter((request) => request.body?.url);
        expect(calls.map(({ body }) => body?.url).some((url) => url?.endsWith("/consume"))).toBe(
          false,
        );
        expect(calls.map((request) => request.body?.auth_index).sort()).toEqual([
          "a",
          "a",
          "b",
          "b",
        ]);
        expect(
          calls.find((request) => request.body?.auth_index === "b")?.body?.header?.[
            "Chatgpt-Account-Id"
          ],
        ).toBe("account-b");
      }),
  );

  it.effect("names the models the hub routes to each account, when the hub lists them", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [...accounts, { ...accounts[1]!, id: "third.json", auth_index: "c" }],
        models: (name) =>
          name === "first.json"
            ? Response.json({ models: [{ id: "gpt-5.6-sol" }, { id: " " }] })
            : name === "third.json"
              ? Response.json({ models: [] })
              : Response.json({}, { status: 404 }),
      });
      const api = yield* test.api;
      const { accounts: result, routeCoverageUnknown } = yield* api.readAccounts(config);
      expect(result.map((account) => account.models)).toEqual([["gpt-5.6-sol"], undefined, []]);
      expect(routeCoverageUnknown).toBe(true);
      expect(result[1]?.usageLimits.windows).toHaveLength(1);
    }),
  );

  it.effect("resolves a missing usage plan from current, then legacy, token plans", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          { ...accounts[0]!, id_token: { chatgpt_account_id: "account-a", plan_type: "free" } },
          {
            ...accounts[1]!,
            id_token: {
              chatgpt_account_id: "account-b",
              plan_type: "go",
              chatgpt_plan_type: "plus",
            },
          },
          {
            ...accounts[1]!,
            id: "third.json",
            auth_index: "c",
            id_token: { chatgpt_account_id: "account-c", chatgpt_plan_type: "free" },
          },
        ],
        upstream: (request) => ({
          status: 200,
          body: {
            ...(request.auth_index === "a" ? { plan_type: "plus" } : {}),
            rate_limit: { primary_window: { used_percent: 12 } },
          },
        }),
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(result.map((account) => [account.plan, account.usageLimits.windows[0]?.kind])).toEqual(
        [
          ["ChatGPT Plus Subscription", "session"],
          ["ChatGPT Go Subscription", "monthly"],
          ["ChatGPT Free Subscription", "monthly"],
        ],
      );
    }),
  );

  it.effect.each([
    "https://tools.test/cliproxy",
    "https://tools.test/cliproxy/",
    "https://tools.test/cliproxy/management.html",
    "https://tools.test/cliproxy/management.html/",
    "https://tools.test/cliproxy/MANAGEMENT.HTML",
    "https://tools.test/cliproxy/management.html?tab=accounts",
    "https://tools.test/cliproxy/management.html#accounts",
    "https://tools.test/cliproxy/management.html/?tab=accounts",
    "https://tools.test/cliproxy/management.html/#accounts",
  ])("keeps the path of a hub served under a prefix: %s", (url) =>
    Effect.gen(function* () {
      const test = fixture();
      const api = yield* test.api;
      yield* api.readAccounts({ ...config, url });
      expect(test.requests.length).toBeGreaterThan(0);
      expect(
        test.requests.every((request) => request.path.startsWith("/cliproxy/v0/management/")),
      ).toBe(true);
    }),
  );

  it.effect("preserves a hub path that only ends with the panel filename", () =>
    Effect.gen(function* () {
      const test = fixture();
      const api = yield* test.api;
      yield* api.readAccounts({ ...config, url: "https://tools.test/team-management.html" });
      expect(test.requests.length).toBeGreaterThan(0);
      expect(
        test.requests.every((request) =>
          request.path.startsWith("/team-management.html/v0/management/"),
        ),
      ).toBe(true);
    }),
  );

  it.effect("anchors relative resets to the usage response even when credits fail later", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1788710400000);
      const test = fixture({
        upstream: (request) =>
          request.url?.endsWith("rate-limit-reset-credits")
            ? { status: 503, delayMs: 1500, body: { token: "do-not-publish" } }
            : {
                status: 200,
                delayMs: 375,
                body: {
                  rate_limit: {
                    primary_window: { used_percent: 12, reset_after_seconds: 3600 },
                    secondary_window: {
                      used_percent: 45,
                      reset_at: null,
                      reset_after_seconds: 86400,
                    },
                  },
                },
              },
      });
      const api = yield* test.api;
      const read = yield* Effect.forkChild(api.readAccounts(config));
      yield* TestClock.adjust(1500);
      const { accounts: result } = yield* Fiber.join(read);
      expect(result[0]?.usageLimits.checkedAt).toBe("2026-09-06T16:00:00.000Z");
      expect(result[0]?.usageLimits.windows).toMatchObject([
        { id: "primary", usedPercent: 12, resetsAt: "2026-09-06T17:00:00.375Z" },
        { id: "secondary", usedPercent: 45, resetsAt: "2026-09-07T16:00:00.375Z" },
      ]);
      expect(result[0]?.usageLimits.resetCredits).toBeUndefined();
    }),
  );

  it.effect("isolates a failed account and never publishes upstream error bodies", () =>
    Effect.gen(function* () {
      const test = fixture({
        upstream: (request) =>
          request.auth_index === "a"
            ? { status: 401, body: { token: "do-not-publish" } }
            : {
                status: 200,
                body: request.url?.endsWith("rate-limit-reset-credits")
                  ? { credits: [] }
                  : {
                      rate_limit: {
                        primary_window: { used_percent: 12, reset_after_seconds: "bad" },
                      },
                    },
              },
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(result[0]?.usageLimits.unavailable).toEqual({
        reason: "probeFailed",
        message: "The provider refused the hub request (HTTP 401).",
      });
      expect(result[1]?.usageLimits.windows[0]?.usedPercent).toBe(12);
      expect(result[1]?.usageLimits.windows[0]?.resetsAt).toBeUndefined();
      expect(encodeJson(result)).not.toContain("do-not-publish");
    }),
  );

  it.effect("maps Claude scoped windows without a scheduler plugin", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ ...accounts[0]!, provider: "claude" }],
        // The usage endpoint answers 429 to requests without a Claude Code user agent.
        upstream: (request) => ({
          status: request.header?.["User-Agent"]?.startsWith("claude-code/") ? 200 : 429,
          body: {
            five_hour: { utilization: 10, resets_at: null },
            seven_day: { utilization: 50, resets_at: "2099-01-01T00:00:00Z" },
            limits: [
              {
                kind: "weekly_scoped",
                percent: 80,
                resets_at: null,
                scope: { model: { display_name: "Fable" } },
              },
            ],
          },
        }),
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(
        result[0]?.usageLimits.windows.map((window) => [window.id, window.usedPercent]),
      ).toEqual([
        ["five_hour", 10],
        ["seven_day", 50],
        ["seven_day_fable", 80],
      ]);
    }),
  );

  it.effect.each([
    {
      name: "spend budget",
      budget: {
        spend: {
          enabled: true,
          used: { amount_minor: 4_631, currency: "USD", exponent: 2 },
          limit: { amount_minor: 50_000, currency: "USD", exponent: 2 },
        },
      },
    },
    {
      name: "extra usage",
      budget: {
        extra_usage: {
          is_enabled: true,
          used_credits: 4_631,
          monthly_limit: 50_000,
          utilization: 9,
        },
      },
    },
  ])("keeps Claude monthly spend from $name beside rolling windows", ({ budget }) =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ ...accounts[0]!, provider: "claude" }],
        upstream: () => ({
          status: 200,
          body: { five_hour: { utilization: 10, resets_at: null }, ...budget },
        }),
      });
      const { accounts: result } = yield* (yield* test.api).readAccounts(config);
      expect(
        result[0]?.usageLimits.windows.map((window) => [window.id, window.usedPercent]),
      ).toEqual([
        ["five_hour", 10],
        ["monthly_spend", expect.closeTo(9.262, 10)],
      ]);
    }),
  );

  it.effect("omits disabled Claude budgets without losing rolling windows", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ ...accounts[0]!, provider: "claude" }],
        upstream: () => ({
          status: 200,
          body: {
            five_hour: { utilization: 10, resets_at: null },
            spend: { enabled: false, used: null, limit: null },
            extra_usage: {
              is_enabled: false,
              used_credits: null,
              monthly_limit: null,
              utilization: null,
            },
          },
        }),
      });
      const { accounts: result } = yield* (yield* test.api).readAccounts(config);
      expect(result[0]?.usageLimits.windows.map((window) => window.id)).toEqual(["five_hour"]);
    }),
  );

  it.effect("keeps a Claude account whose window reports no utilization", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ ...accounts[0]!, provider: "claude" }],
        upstream: () => ({
          status: 200,
          body: {
            five_hour: { utilization: null, resets_at: null },
            seven_day: { utilization: 50, resets_at: "2099-01-01T00:00:00Z" },
          },
        }),
      });
      const { accounts: result } = yield* (yield* test.api).readAccounts(config);
      expect(result[0]?.usageLimits.unavailable).toBeUndefined();
      expect(
        result[0]?.usageLimits.windows.map((window) => [window.id, window.usedPercent]),
      ).toEqual([["seven_day", 50]]);
    }),
  );

  it.effect("reads an xAI account as Grok with Grok CLI headers", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ id: "xai.json", auth_index: "x", provider: "xai", email: "x@example.com" }],
        upstream: () => ({
          status: 200,
          body: {
            config: {
              creditUsagePercent: 40,
              currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2099-01-01T00:00:00Z" },
            },
          },
        }),
      });
      const {
        accounts: [account],
      } = yield* (yield* test.api).readAccounts(config);
      expect(account).toMatchObject({ driver: "grok", email: "x@example.com" });
      expect(account?.usageLimits.windows).toMatchObject([
        { id: "subscription", kind: "weekly", usedPercent: 40 },
      ]);
      const call = test.requests.find((request) => request.body?.url)?.body;
      expect(call?.method).toBe("GET");
      expect(call?.url).toBe("https://cli-chat-proxy.grok.com/v1/billing?format=credits");
      expect(call?.header).toMatchObject({
        "x-xai-token-auth": "xai-grok-cli",
        "x-grok-client-version": expect.any(String),
        "User-Agent": expect.stringMatching(/^grok-cli\//),
      });
    }),
  );

  it.effect.each([
    { name: "a refused xAI call", provider: "xai", status: 403, body: { error: "denied" } },
    { name: "a malformed xAI answer", provider: "xai", status: 200, body: { config: "x" } },
  ])("reports $name as unreadable", ({ provider, status, body }) =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ id: `${provider}.json`, auth_index: "a", provider }],
        upstream: () => ({ status, body }),
      });
      const {
        accounts: [account],
      } = yield* (yield* test.api).readAccounts(config);
      expect(account?.usageLimits.unavailable?.reason).toBe("probeFailed");
    }),
  );

  it.effect("skips accounts of providers the hub table does not know", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          { id: "kiro.json", auth_index: "k", provider: "kiro", email: "k@example.com" },
          // Antigravity only allows ACP clients, so its internal quota API is never called.
          { id: "antigravity.json", auth_index: "g", provider: "antigravity", project_id: "p" },
          { ...accounts[0]!, provider: "claude" },
        ],
        upstream: () => ({ status: 200, body: { five_hour: { utilization: 1, resets_at: null } } }),
      });
      const { accounts: result } = yield* (yield* test.api).readAccounts(config);
      expect(result.map((account) => account.driver)).toEqual(["claudeAgent"]);
      expect(test.requests.map((request) => request.body?.auth_index)).not.toContain("k");
      expect(test.requests.map((request) => request.body?.auth_index)).not.toContain("g");
    }),
  );

  it.effect("pins redemption to the displayed credit and clears only that account's cooldown", () =>
    Effect.gen(function* () {
      const test = fixture();
      const api = yield* test.api;
      expect(yield* api.consume(config, "second.json", "credit-b")).toEqual({ outcome: "reset" });
      expect(yield* api.consume(config, "second.json", "credit-b")).toEqual({ outcome: "reset" });
      const redemptions = test.requests.filter((request) =>
        request.body?.url?.endsWith("/consume"),
      );
      expect(redemptions).toHaveLength(2);
      expect(redemptions[0]?.body?.data).toBe(redemptions[1]?.body?.data);
      expect(redemptions[0]?.body?.data).toBe(
        encodeJson({
          redeem_request_id: "519d5243-011a-5b7b-91f3-44d85f095705",
          credit_id: "credit-b",
        }),
      );
      expect(
        test.requests
          .filter((request) => request.path.endsWith("/reset-quota"))
          .map((request) => request.body?.auth_index),
      ).toEqual(["b", "b"]);
    }),
  );

  it.effect("reports redemption success even if cooldown clearing fails", () =>
    Effect.gen(function* () {
      const api = yield* fixture({ cooldownStatus: 404 }).api;
      const result = yield* api.consume(config, "first.json", "credit");
      expect(result.outcome).toBe("reset");
      expect(result.warning).toContain("cooldown");
    }),
  );

  it.effect("skips disabled accounts and rejects redemption on them", () =>
    Effect.gen(function* () {
      const test = fixture({ accounts: [{ ...accounts[0]!, disabled: true }] });
      const api = yield* test.api;
      expect(yield* api.readAccounts(config)).toMatchObject({
        accounts: [],
        unreadProviders: [],
        disabledAccountCount: 1,
      });
      expect((yield* api.consume(config, "first.json", "credit").pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      expect(test.requests.every((request) => request.path.endsWith("/auth-files"))).toBe(true);
    }),
  );

  it.effect("reads fresh Devin daily and weekly quota from the account listing", () =>
    Effect.gen(function* () {
      const observedAt = "2026-09-06T16:00:00Z";
      const resetsAt = "2026-09-07T00:00:00Z";
      yield* TestClock.setTime(Date.parse(observedAt));
      const test = fixture({
        accounts: [
          {
            id: "devin.json",
            auth_index: "d",
            provider: "devin",
            supports_quota: true,
            quota: {
              observed_at: observedAt,
              signals: {
                plan: "Teams",
                daily_quota_remaining_percent: "75.55%",
                weekly_quota_remaining_percent: "105",
                daily_quota_reset_at: resetsAt,
                weekly_quota_reset_at: "unknown",
              },
            },
          },
        ],
        models: () => Response.json({ models: [{ id: "devin/claude-opus-5-5" }] }),
      });
      const api = yield* test.api;
      expect(yield* api.readAccounts(config)).toMatchObject({
        accounts: [
          {
            id: "devin.json",
            driver: "claudeAgent",
            plan: "Teams",
            models: ["devin/claude-opus-5-5"],
            usageLimits: {
              windows: [
                {
                  id: "daily",
                  label: "Daily",
                  kind: "session",
                  windowDurationMins: 1440,
                  usedPercent: 24.5,
                  resetsAt,
                },
                {
                  id: "weekly",
                  label: "Weekly",
                  kind: "weekly",
                  windowDurationMins: 10080,
                  usedPercent: 0,
                },
              ],
            },
          },
        ],
        unreadProviders: [],
      });
    }),
  );

  it.effect.each([
    { refreshSucceeds: true, windowId: "weekly", usedPercent: 20, plan: "Pro" },
    { refreshSucceeds: false, windowId: "daily", usedPercent: 75, plan: "Teams" },
  ])(
    "refreshes a stale Devin observation and falls back to model signals (ok=$refreshSucceeds)",
    ({ refreshSucceeds, windowId, usedPercent, plan }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-09-06T16:00:00Z"));
        const test = fixture({
          accounts: [
            {
              id: "devin.json",
              name: "devin-active.json",
              auth_index: "d",
              provider: "devin",
              quota: {
                observed_at: "2026-09-06T15:57:00Z",
                signals: { daily_quota_remaining_percent: "" },
              },
              model_quotas: {
                "devin/claude-opus-5-5": {
                  signals: { plan: "Teams", daily_quota_remaining_percent: "25" },
                },
              },
            },
          ],
          refresh: () =>
            refreshSucceeds
              ? Response.json({
                  ok: true,
                  auth: {
                    id: "devin.json",
                    provider: "devin",
                    model_states: {
                      "devin/claude-opus-5-5": {
                        quota: { signals: { plan: "Pro", weekly_quota_remaining_percent: "80%" } },
                      },
                    },
                  },
                })
              : Response.json({}, { status: 503 }),
        });
        const api = yield* test.api;
        expect(yield* api.readAccounts(config)).toMatchObject({
          accounts: [
            {
              driver: "claudeAgent",
              issuer: "devin",
              plan,
              usageLimits: {
                ...(refreshSucceeds ? {} : { checkedAt: "2026-09-06T15:57:00.000Z" }),
                windows: [{ id: windowId, usedPercent }],
              },
            },
          ],
          unreadProviders: [],
        });
        expect(test.requests.find(({ path }) => path.endsWith("/refresh"))?.body).toEqual({
          name: "devin-active.json",
          auth_index: "d",
        });
      }),
  );

  it.effect("fetches plugin quota when a supported Devin account has no usable observations", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ id: "devin.json", auth_index: "d", provider: "devin", supports_quota: true }],
        refresh: () => Response.json({}, { status: 404 }),
        fetchQuota: () =>
          Response.json({
            groups: [{ buckets: [{ window: "Requests", remainingFraction: 0 }] }],
          }),
      });
      const api = yield* test.api;
      expect(yield* api.readAccounts(config)).toMatchObject({
        accounts: [
          {
            driver: "claudeAgent",
            usageLimits: { windows: [{ kind: "other", usedPercent: 100 }] },
          },
        ],
        unreadProviders: [],
      });
      expect(test.requests.flatMap(({ path, body }) => (body ? [{ path, body }] : []))).toEqual([
        {
          path: "/v0/management/auth-files/refresh",
          body: { name: "devin.json", auth_index: "d" },
        },
        { path: "/v0/management/quota/fetch", body: { provider: "devin", auth_index: "d" } },
      ]);
    }),
  );

  it.effect("infers drivers for generic quota and honors the source allowlist", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          { id: "openai", auth_index: "o", provider: "custom", supports_quota: true },
          {
            id: "xai",
            auth_index: "x",
            provider: "other",
            supports_quota: true,
            quota: { signals: { "5h-used-percent": "30.2%" } },
          },
          {
            id: "google",
            auth_index: "g",
            provider: "third",
            quota: { signals: { weekly_remaining_percent: "82%" } },
          },
          { id: "devin", auth_index: "d", provider: "devin", supports_quota: true },
        ],
        models: (name) =>
          Response.json({
            models: [
              {
                id:
                  { openai: "gateway/o3-mini", xai: "grok-4", google: "gemini-3" }[name] ??
                  "devin/claude-opus-5-5",
              },
            ],
          }),
        fetchQuota: (body) => {
          expect(body).toEqual({ auth_index: "o", provider: "custom" });
          return Response.json({
            subscription: { tier: "Premium" },
            groups: [
              {
                displayName: "Chat",
                buckets: [
                  { window: "5h", remainingFraction: 0.5 },
                  { window: "7d", remainingFraction: 0.4455 },
                  { window: "not-a-limit" },
                ],
              },
              {
                display_name: "API",
                buckets: [
                  { window: "30d", remaining_fraction: 0.25, reset_time: "2026-10-01T00:00:00Z" },
                ],
              },
            ],
          });
        },
      });
      const api = yield* test.api;
      const allowedProviders = [ProviderDriverKind.make("codex"), ProviderDriverKind.make("grok")];
      const result = yield* api.readAccounts({ ...config, allowedProviders });
      expect(result).toMatchObject({
        accounts: [
          {
            driver: "codex",
            plan: "Premium",
            usageLimits: {
              windows: [
                { kind: "session", usedPercent: 50 },
                { kind: "weekly", usedPercent: 55.5 },
                { kind: "monthly", usedPercent: 75, resetsAt: "2026-10-01T00:00:00Z" },
              ],
            },
          },
          { driver: "grok", usageLimits: { windows: [{ kind: "session", usedPercent: 30.2 }] } },
        ],
        unreadProviders: ["devin", "third"],
        unreadModels: ["devin/claude-opus-5-5", "gemini-3"],
      });
      const optedIn = yield* api.readAccounts({
        ...config,
        allowedProviders: [...allowedProviders, ProviderDriverKind.make("antigravity")],
      });
      expect(optedIn.accounts[2]).toMatchObject({
        driver: "antigravity",
        usageLimits: { windows: [{ kind: "weekly", usedPercent: 18 }] },
      });
    }),
  );

  it.effect("refreshes cold-start devin accounts that lack cached quota metadata", () =>
    Effect.gen(function* () {
      const refreshedAt = "2026-09-06T16:10:00Z";
      yield* TestClock.setTime(Date.parse(refreshedAt));
      const test = fixture({
        accounts: [{ id: "devin-cold.json", auth_index: "dc", provider: "devin" }],
        models: () => Response.json({ models: [{ id: "devin/claude-opus-5-5" }] }),
        refresh: () =>
          Response.json({
            ok: true,
            auth: {
              quota: {
                observed_at: refreshedAt,
                signals: {
                  daily_quota_remaining: "40",
                  daily_quota_limit: "100",
                },
              },
            },
          }),
      });
      const api = yield* test.api;
      expect(yield* api.readAccounts(config)).toMatchObject({
        unreadProviders: [],
        accounts: [
          {
            id: "devin-cold.json",
            driver: "claudeAgent",
            usageLimits: {
              windows: [{ id: "daily", kind: "session", usedPercent: 60 }],
            },
          },
        ],
      });
    }),
  );

  it.effect("falls back to unreadProviders for devin when refresh fails on older servers", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ id: "devin-old.json", auth_index: "do", provider: "devin" }],
        models: () => Response.json({ models: [{ id: "devin/claude-opus" }] }),
        refresh: () => Response.json({}, { status: 404 }),
      });
      const api = yield* test.api;
      expect(yield* api.readAccounts(config)).toMatchObject({
        accounts: [],
        unreadProviders: ["devin"],
        unreadModels: ["devin/claude-opus"],
      });
    }),
  );

  it.effect(
    "retries stale devin quota via quota/fetch, reads generic model_quotas, and falls back when a built-in probe fails",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-09-06T16:10:00Z"));
        const test = fixture({
          accounts: [
            {
              id: "devin-stale.json",
              auth_index: "ds",
              provider: "devin",
              supports_quota: true,
              quota_provider: "anthropic",
              quota: {
                observed_at: "2026-09-06T15:50:00Z",
                signals: { daily_quota_remaining_percent: "10" },
              },
            },
            {
              id: "plugin-models.json",
              auth_index: "pm",
              provider: "custom",
              model_quotas: {
                "gpt-6-astra": {
                  observed_at: "2026-09-06T16:09:30Z",
                  signals: { "5h-used-percent": "12" },
                },
              },
            },
            {
              id: "claude-plugin.json",
              auth_index: "cp",
              provider: "claude",
              supports_quota: true,
            },
          ],
          refresh: () => Response.json({}, { status: 503 }),
          fetchQuota: (body) => {
            if (body?.auth_index === "ds") {
              return Response.json({
                groups: [
                  { displayName: "Devin", buckets: [{ window: "5h", remainingFraction: 0.7 }] },
                ],
              });
            }
            return Response.json({
              groups: [
                { displayName: "Plugin", buckets: [{ window: "5h", remainingFraction: 0.6 }] },
              ],
            });
          },
          upstream: () => ({ status: 503, body: {} }),
        });
        const api = yield* test.api;
        expect(yield* api.readAccounts(config)).toMatchObject({
          unreadProviders: [],
          accounts: [
            {
              id: "devin-stale.json",
              driver: "claudeAgent",
              issuer: "devin",
              usageLimits: {
                checkedAt: "2026-09-06T16:10:00.000Z",
                windows: [{ usedPercent: 30 }],
              },
            },
            {
              id: "plugin-models.json",
              driver: "codex",
              models: ["gpt-6-astra"],
              usageLimits: {
                checkedAt: "2026-09-06T16:09:30.000Z",
                windows: [{ kind: "session", usedPercent: 12 }],
              },
            },
            {
              id: "claude-plugin.json",
              driver: "claudeAgent",
              issuer: "claude",
              usageLimits: { windows: [{ usedPercent: 40 }] },
            },
          ],
        });
      }),
  );

  it.effect.each([
    { missing: false, unreadModels: ["gemini", "qwen/coder"] },
    { missing: true, unreadModels: null },
  ])(
    "reads model routes for unsupported providers (missing=$missing)",
    ({ missing, unreadModels }) =>
      Effect.gen(function* () {
        const test = fixture({
          accounts: [
            { id: "qwen.json", auth_index: "d", provider: "qwen" },
            { id: "gemini.json", auth_index: "g", provider: "antigravity" },
            { id: "other.json", auth_index: "o", provider: "qwen" },
            { id: "off.json", auth_index: "x", provider: "qwen", disabled: true },
          ],
          models: (name) => {
            if (name === "other.json") {
              return missing ? Response.json({}, { status: 404 }) : Response.json({ models: [] });
            }
            if (name === "qwen.json") {
              return Response.json({ models: [{ id: "qwen/coder" }] });
            }
            expect(name).toBe("gemini.json");
            return Response.json({ models: [{ id: "gemini" }, { id: "gemini" }] });
          },
        });
        const api = yield* test.api;
        expect(yield* api.readAccounts(config)).toMatchObject({
          accounts: [],
          unreadProviders: ["antigravity", "qwen"],
          unreadModels,
          routeCoverageUnknown: missing,
        });
        expect(test.requests.map(({ path }) => path)).toEqual([
          "/v0/management/auth-files",
          ...Array.from({ length: 3 }, () => "/v0/management/auth-files/models"),
        ]);
      }),
  );

  it.effect("keeps the same redemption id after an uncertain upstream failure", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const test = fixture({
        upstream: () =>
          ++attempts === 1
            ? { status: 503, body: {} }
            : { status: 200, body: { code: "already_redeemed" } },
      });
      const api = yield* test.api;
      expect((yield* api.consume(config, "first.json", "credit").pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      expect(yield* api.consume(config, "first.json", "credit")).toEqual({
        outcome: "alreadyRedeemed",
      });
      const data = test.requests
        .filter((request) => request.body?.url?.endsWith("/consume"))
        .map((request) => request.body?.data);
      expect(data[0]).toBe(data[1]);
      expect(test.requests.filter((request) => request.path.endsWith("/reset-quota"))).toHaveLength(
        1,
      );
    }),
  );

  it.effect("rejects unknown accounts without forwarding a redemption", () =>
    Effect.gen(function* () {
      const test = fixture();
      const api = yield* test.api;
      const result = yield* api.consume(config, "missing.json", "credit").pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      expect(test.requests).toHaveLength(1);
    }),
  );

  it.effect("orders model_quotas newest first while skipping empty signal entries", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-09-06T16:10:00Z"));
      const test = fixture({
        accounts: [
          {
            id: "multi-model.json",
            auth_index: "mm",
            provider: "custom",
            model_quotas: {
              "gpt-older": {
                observed_at: "2026-09-06T16:08:00Z",
                signals: { "5h-used-percent": "20" },
              },
              "gpt-empty-newest": {
                observed_at: "2026-09-06T16:09:50Z",
                signals: {},
              },
              "gpt-newest-valid": {
                observed_at: "2026-09-06T16:09:30Z",
                signals: { "5h-used-percent": "42", plan: "Pro" },
              },
            },
          },
        ],
      });
      const api = yield* test.api;
      expect(yield* api.readAccounts(config)).toMatchObject({
        accounts: [
          {
            id: "multi-model.json",
            plan: "Pro",
            models: ["gpt-newest-valid", "gpt-older"],
            usageLimits: {
              checkedAt: "2026-09-06T16:09:30.000Z",
              windows: [
                {
                  kind: "session",
                  usedPercent: 42,
                  modelIds: ["gpt-newest-valid"],
                },
                {
                  kind: "session",
                  usedPercent: 20,
                  modelIds: ["gpt-older"],
                },
              ],
            },
          },
        ],
      });
    }),
  );

  it.effect(
    "leniently decodes optional CPA health fields (unavailable, status, next_retry_after, weight, recent_requests, passive signals)",
    () =>
      Effect.gen(function* () {
        const futureRetry = "2099-01-02T00:00:00.000Z";
        const health = extractCpaAuthFileHealth({
          unavailable: true,
          status: "cooldown",
          next_retry_after: futureRetry,
          weight: 2,
          recent_requests: 17,
        });
        expect(health).toEqual({
          unavailable: true,
          status: "cooldown",
          nextRetryAfter: futureRetry,
          weight: 2,
          recentRequests: 17,
        });
        expect(extractCpaAuthFileHealth({})).toEqual({ unavailable: false });

        const test = fixture({
          accounts: [
            {
              id: "cpa-cool.json",
              auth_index: "c1",
              provider: "antigravity",
              unavailable: true,
              status: "rate_limited",
              next_retry_after: futureRetry,
              weight: 1,
              recent_requests: 9,
              quota: {
                observed_at: "2026-09-06T16:09:30Z",
                signals: {
                  session_remaining_percent: "60",
                  plan: "Ultra",
                },
              },
            },
          ],
        });
        const api = yield* test.api;
        const result = yield* api.readAccounts(config);
        expect(result.accounts).toHaveLength(1);
        expect(result.accounts[0]?.usageLimits.windows).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: "cpa_cooldown",
              kind: "session",
              usedPercent: 100,
              resetsAt: futureRetry,
            }),
          ]),
        );
      }),
  );
});
