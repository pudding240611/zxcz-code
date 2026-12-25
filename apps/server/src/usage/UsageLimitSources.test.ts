import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  ServerConfigStreamEvent,
  UsageLimitSourceId,
  type ServerProviderUsageWindow,
  type ServerProvider,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ResetCreditCoordinator from "../provider/resetCreditCoordinator.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkflowQuota from "../workflows/WorkflowQuota.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

const encodeConfigEvent = Schema.encodeSync(ServerConfigStreamEvent);

it.effect("skips disabled sources before resolving management credentials", () =>
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    yield* sources.refreshSource(UsageLimitSourceId.make("paused"));
    expect(yield* sources.current).toMatchObject([{ id: "paused", paused: true, accounts: [] }]);
  }).pipe(
    Effect.provide([
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("paused")]: {
            kind: "cliproxy",
            url: "https://hub.test",
            enabled: false,
            managementKey: { provider: SecretProviderId.make("vault"), reference: "management" },
          },
        },
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.mock(SecretResolver.SecretResolver)({
        read: () => Effect.die("Unexpected credential lookup"),
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Unexpected network request")),
      ),
      NodeCrypto.layer,
      ResetCreditCoordinator.layerTest,
    ]),
  ),
);

it.effect("coalesces a targeted refresh with startup and discards a replaced endpoint", () => {
  const id = UsageLimitSourceId.make("hub");
  const initial = {
    kind: "cliproxy",
    url: "https://old.test",
    managementKey: "test-token",
    enabled: true,
  } as const;
  return Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const newStarted = yield* Deferred.make<void>();
    const releaseNew = yield* Deferred.make<void>();
    const seen: string[] = [];
    const sources = yield* UsageLimitSources.make.pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request, url) =>
          Effect.gen(function* () {
            seen.push(url.hostname);
            if (url.hostname === "old.test") {
              yield* Deferred.succeed(started, undefined);
              return yield* Effect.never.pipe(
                Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
              );
            }
            yield* Deferred.succeed(newStarted, undefined);
            yield* Deferred.await(releaseNew);
            return HttpClientResponse.fromWeb(request, Response.json({ files: [] }));
          }),
        ),
      ),
    );
    yield* Deferred.await(started);
    const same = yield* sources
      .refreshSource(id)
      .pipe(Effect.forkChild({ startImmediately: true }));
    expect(seen).toEqual(["old.test"]);
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* settings.updateSettings({
      usageLimitSources: {
        [id]: { ...initial, url: "https://new.test", managementKey: "new-test-token" },
      },
    });
    yield* Deferred.await(interrupted);
    yield* Fiber.join(same);
    expect(yield* sources.current).toMatchObject([
      { endpoint: "https://new.test", pending: true, accounts: [] },
    ]);
    const replaced = yield* sources
      .refreshSource(id)
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(newStarted);
    yield* Deferred.succeed(releaseNew, undefined);
    yield* Fiber.join(replaced);
    expect(seen).toEqual(["old.test", "new.test"]);
    expect((yield* sources.current).map(({ endpoint }) => endpoint)).toEqual(["https://new.test"]);
  }).pipe(
    Effect.provide([
      ServerSettings.layerTest({ usageLimitSources: { [id]: initial } }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.mock(SecretResolver.SecretResolver)({
        read: (references) => Effect.succeed(references.map(() => undefined)),
      }),
      NodeCrypto.layer,
      ResetCreditCoordinator.layerTest,
    ]),
  );
});

it.effect("keeps malformed source URLs encodable for config subscribers", () =>
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    const snapshots = yield* sources.current;
    expect(snapshots.map((source) => source.label)).toEqual([
      "local-hub",
      "opaque-hub",
      "Named hub",
      "hub.test:8317",
      "Usage limit source",
    ]);
    // Only an http(s) hub URL names an endpoint an agent can be sent to.
    expect(snapshots.map((source) => source.origin)).toEqual([
      undefined,
      undefined,
      undefined,
      "https://hub.test:8317",
      undefined,
    ]);
    expect(snapshots[3]?.endpoint).toBe("https://hub.test:8317/team-a");
    expect(() =>
      encodeConfigEvent({
        version: 1,
        type: "usageLimitSourcesUpdated",
        payload: { sources: snapshots },
      }),
    ).not.toThrow();
    expect(snapshots.every((source) => source.error === "No management key configured.")).toBe(
      true,
    );
  }).pipe(
    Effect.provide([
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("local-hub")]: {
            kind: "cliproxy",
            url: "localhost:8317",
            managementKey: "",
            enabled: true,
          },
          [UsageLimitSourceId.make("opaque-hub")]: {
            kind: "cliproxy",
            url: "file:///tmp/hub",
            managementKey: "",
            enabled: true,
          },
          [UsageLimitSourceId.make("named-hub")]: {
            kind: "cliproxy",
            url: "localhost:8317",
            label: "Named hub",
            managementKey: "",
            enabled: true,
          },
          [UsageLimitSourceId.make("valid-hub")]: {
            kind: "cliproxy",
            url: "https://hub.test:8317/team-a/management.html",
            managementKey: "",
            enabled: true,
          },
          [UsageLimitSourceId.make(" ")]: {
            kind: "cliproxy",
            url: "localhost:8317",
            managementKey: "",
            enabled: true,
          },
        },
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Unexpected network request")),
      ),
      NodeCrypto.layer,
      ResetCreditCoordinator.layerTest,
    ]),
  ),
);

it.effect("publishes validated HTTP quotas as display-only accounts", () => {
  const window = { id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 35 };
  const accounts = [
    { id: "account", label: "External plan", providerInstanceId: "work-codex", windows: [window] },
  ];
  let usedPercent = 35;
  let oversized = false;
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      expect(url.href).toBe("https://quota.test/v1");
      expect(request.headers.authorization).toBe("Bearer test-token");
      return HttpClientResponse.fromWeb(
        request,
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  JSON.stringify({
                    version: 1,
                    accounts: [{ ...accounts[0], windows: [{ ...window, usedPercent }] }],
                  }),
                ),
              );
              if (oversized) controller.enqueue(new Uint8Array(1024 * 1024).fill(32));
              controller.close();
            },
          }),
        ),
      );
    }),
  );
  return Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    const [snapshot] = yield* sources.current;
    expect(snapshot).toMatchObject({ kind: "http", accounts: [], quotaAccounts: accounts });
    expect(snapshot?.origin).toBeUndefined();
    usedPercent = 101;
    yield* sources.refresh;
    const [failed] = yield* sources.current;
    expect(failed).toMatchObject({ accounts: [], error: "Could not read the HTTP quota source." });
    expect(failed?.quotaAccounts).toBeUndefined();
    usedPercent = 35;
    oversized = true;
    yield* sources.refresh;
    expect((yield* sources.current)[0]).toMatchObject({
      accounts: [],
      error: "Could not read the HTTP quota source.",
    });
  }).pipe(
    Effect.provide([
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("quota")]: {
            kind: "http",
            url: "https://quota.test/v1",
            managementKey: "test-token",
            enabled: true,
          },
        },
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(HttpClient.HttpClient, client),
      NodeCrypto.layer,
      ResetCreditCoordinator.layerTest,
    ]),
  );
});

it.effect("reads a management key from its secret provider", () => {
  const authorizations: Array<string | undefined> = [];
  const keySource = (reference: string) => ({
    provider: SecretProviderId.make("homelab"),
    reference,
  });
  return Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    const snapshots = yield* sources.streamChanges.pipe(
      Stream.filter((next) => next.length === 2 && next.every((source) => !source.pending)),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
    );
    expect(snapshots.map(({ id, error }) => ({ id, error }))).toEqual([
      { id: "resolved-hub", error: undefined },
      {
        id: "unresolved-hub",
        error: "Could not read the management key from its secret provider.",
      },
    ]);
    expect(authorizations).toEqual(["Bearer resolved-key"]);
  }).pipe(
    Effect.provide([
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("resolved-hub")]: {
            kind: "cliproxy",
            url: "https://resolved.test",
            managementKey: keySource("cliproxy#key"),
            enabled: true,
          },
          [UsageLimitSourceId.make("unresolved-hub")]: {
            kind: "cliproxy",
            url: "https://unresolved.test",
            managementKey: keySource("missing#key"),
            enabled: true,
          },
        },
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) =>
          Effect.succeed(
            references.map((reference) =>
              reference.reference === "cliproxy#key" ? "resolved-key" : undefined,
            ),
          ),
        invalidate: () => Effect.void,
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            authorizations.push(request.headers.authorization);
            return HttpClientResponse.fromWeb(request, Response.json({ files: [] }));
          }),
        ),
      ),
      NodeCrypto.layer,
      ResetCreditCoordinator.layerTest,
    ]),
  );
});

it.effect("keeps an account's last good reading when the hub's next read of it is refused", () => {
  let refused = true;
  let listingStatus = 200;
  let workspace = "account-a";
  let listsIdentity = true;
  const readSource = Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    return Effect.gen(function* () {
      yield* sources.refresh;
      const [source] = yield* sources.current;
      return source;
    });
  });
  return Effect.gen(function* () {
    const source = yield* readSource;
    const read = Effect.map(source, (snapshot) => snapshot?.accounts[0]?.usageLimits);
    // Nothing to keep yet: the account stays listed as unreadable.
    const initial = yield* source;
    expect(initial?.accounts[0]?.usageLimits).toMatchObject({
      windows: [],
      unavailable: { reason: "probeFailed" },
    });
    expect(initial).toMatchObject({
      unreadProviders: ["devin"],
      unreadModels: ["devin/claude-opus"],
    });
    refused = false;
    const good = yield* read;
    expect(good?.windows.map((window) => window.usedPercent)).toEqual([78]);
    expect(good?.unavailable).toBeUndefined();
    listingStatus = 401;
    const unavailable = yield* source;
    expect(unavailable?.error).toContain("401");
    expect(unavailable?.accounts).toEqual([]);
    expect(unavailable?.staleAccounts?.[0]?.usageLimits).toEqual(good);
    listingStatus = 200;
    refused = true;
    const stale = yield* source;
    expect(stale?.accounts[0]?.lastKnownLimits).toEqual(good);
    expect(stale?.accounts[0]?.usageLimits.unavailable?.reason).toBe("probeFailed");
    // The same auth file now holds another login, whose reading is unknown.
    workspace = "account-b";
    const replaced = yield* source;
    expect(replaced?.accounts[0]?.usageLimits).toMatchObject({
      windows: [],
      unavailable: { reason: "probeFailed" },
    });
    expect(replaced?.accounts[0]?.lastKnownLimits).toBeUndefined();
    // A file that lists no login cannot show whether the next one is the same.
    listsIdentity = false;
    refused = false;
    yield* read;
    refused = true;
    expect(yield* read).toMatchObject({ windows: [], unavailable: { reason: "probeFailed" } });
  }).pipe(
    Effect.provide([
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("hub")]: {
            kind: "cliproxy",
            url: "http://hub.test:8317",
            managementKey: "management-secret",
            enabled: true,
          },
        },
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            const url = new URL(request.url);
            if (url.pathname.endsWith("/auth-files")) {
              if (listingStatus !== 200) {
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({}, { status: listingStatus }),
                );
              }
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  files: [
                    {
                      id: "first.json",
                      auth_index: "a",
                      provider: "codex",
                      ...(listsIdentity
                        ? {
                            email: "first@example.com",
                            id_token: { chatgpt_account_id: workspace },
                          }
                        : {}),
                    },
                    { id: "devin.json", auth_index: "d", provider: "devin" },
                  ],
                }),
              );
            }
            if (url.pathname.endsWith("/auth-files/models")) {
              return HttpClientResponse.fromWeb(
                request,
                url.searchParams.get("name") === "devin.json"
                  ? Response.json({ models: [{ id: "devin/claude-opus" }] })
                  : Response.json({}, { status: 404 }),
              );
            }
            const usage = {
              plan_type: "pro",
              rate_limit: {
                secondary_window: {
                  used_percent: 78,
                  reset_at: 4070908800,
                  limit_window_seconds: 604800,
                },
              },
            };
            return HttpClientResponse.fromWeb(
              request,
              Response.json(
                refused
                  ? { status_code: 429, body: "{}" }
                  : { status_code: 200, body: JSON.stringify(usage) },
              ),
            );
          }),
        ),
      ),
      NodeCrypto.layer,
      ResetCreditCoordinator.layerTest,
    ]),
  );
});

it.effect("manual redemption invalidates a refused account read across hub aliases", () => {
  const first = UsageLimitSourceId.make("primary");
  const alias = UsageLimitSourceId.make("alias");
  const requests: string[] = [];
  let redeemed = false;
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const path = new URL(request.url).pathname;
      const json = (value: unknown, status = 200) =>
        HttpClientResponse.fromWeb(request, Response.json(value, { status }));
      if (path.endsWith("/auth-files/models")) return json({ models: [{ id: "gpt-5.6-sol" }] });
      if (path.endsWith("/auth-files")) {
        if (redeemed && request.headers.authorization === "Bearer alias-key") return json({}, 503);
        return json({
          files: [
            {
              id: "seat.json",
              auth_index: "s",
              provider: "codex",
              email: "fixture@example.test",
              id_token: { chatgpt_account_id: "seat-workspace" },
            },
          ],
        });
      }
      if (path.endsWith("/reset-quota")) return json({});
      const raw =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      const target = (JSON.parse(raw) as { url: string }).url;
      requests.push(target);
      if (target.endsWith("/consume")) {
        redeemed = true;
        return json({ status_code: 200, body: JSON.stringify({ code: "reset" }) });
      }
      if (redeemed) return json({ status_code: 429, body: "{}" });
      const body = target.endsWith("/rate-limit-reset-credits")
        ? { credits: [] }
        : {
            plan_type: "pro",
            rate_limit: { primary_window: { used_percent: 100, reset_at: 4070908800 } },
          };
      return json({ status_code: 200, body: JSON.stringify(body) });
    }),
  );
  return Effect.gen(function* () {
    const service = yield* UsageLimitSources.make;
    yield* service.refresh;
    expect(
      (yield* service.current).map(
        ({ accounts }) => accounts[0]?.usageLimits.windows[0]?.usedPercent,
      ),
    ).toEqual([100, 100]);
    expect(requests.filter((target) => target.endsWith("/consume"))).toHaveLength(0);
    expect(
      yield* service.consumeResetCredit({
        sourceId: first,
        accountId: "seat.json",
        creditId: "fixture-card",
      }),
    ).toEqual({ outcome: "reset" });
    yield* service.refresh;
    for (const source of yield* service.current) {
      if (source.id === alias) {
        expect(source.error).toContain("503");
        expect(source.staleAccounts).toEqual([]);
        expect(source.accounts).toEqual([]);
        continue;
      }
      expect(source.accounts[0]?.usageLimits).toMatchObject({
        windows: [],
        unavailable: { reason: "probeFailed" },
      });
      expect(source.accounts[0]?.usageLimits.resetCredits).toBeUndefined();
      expect(source.accounts[0]?.lastKnownLimits).toBeUndefined();
    }
    expect(requests.filter((target) => target.endsWith("/consume"))).toHaveLength(1);
  }).pipe(
    Effect.provide([
      ServerSettings.layerTest({
        usageLimitSources: {
          [first]: {
            kind: "cliproxy",
            url: "https://fixture.test/gateway",
            managementKey: "first-key",
            enabled: true,
          },
          [alias]: {
            kind: "cliproxy",
            url: "https://fixture.test/gateway/management.html/",
            managementKey: "alias-key",
            enabled: true,
          },
        },
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      Layer.succeed(HttpClient.HttpClient, http),
      NodeCrypto.layer,
      ResetCreditCoordinator.layerTest,
    ]),
  );
});

const NOW = Date.parse("2026-11-13T12:00:00.000Z");
const at = (hours: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW + hours * 3_600_000));
const spent = (id: string, hours: number): ServerProviderUsageWindow => ({
  id,
  kind: "weekly",
  label: id,
  usedPercent: 100,
  resetsAt: at(hours),
});
const hub = (
  accounts: ReadonlyArray<{
    driver?: string;
    models?: ReadonlyArray<string>;
    windows?: ReadonlyArray<ServerProviderUsageWindow>;
    unavailable?: true;
  }>,
): UsageLimitSourceSnapshot => ({
  id: UsageLimitSourceId.make("hub"),
  kind: "cliproxy",
  label: "hub",
  checkedAt: at(0),
  accounts: accounts.map((account, index) => ({
    id: `account-${index}`,
    driver: ProviderDriverKind.make(account.driver ?? "claudeAgent"),
    ...(account.models ? { models: account.models } : {}),
    usageLimits: {
      checkedAt: at(0),
      windows: account.windows ?? [],
      ...(account.unavailable ? { unavailable: { reason: "probeFailed" as const } } : {}),
    },
  })),
});

it.each([
  {
    name: "earliest refill when every account is spent, each at its latest spent window",
    accounts: [
      { windows: [spent("five_hour", 1), spent("seven_day", 3)] },
      { windows: [spent("five_hour", 2)] },
      { driver: "codex", windows: [] },
    ],
    model: "claude-haiku-5-5",
    expected: at(2),
  },
  {
    name: "unknown while an account still has room",
    accounts: [{ windows: [spent("five_hour", 1)] }, { windows: [] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "unknown while an account could not be read",
    accounts: [{ windows: [spent("five_hour", 1)] }, { unavailable: true as const }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "unknown when a spent window has no reset or already reset",
    accounts: [{ windows: [{ ...spent("five_hour", 1), resetsAt: undefined }] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "a model-scoped weekly window blocks only its own model",
    accounts: [{ windows: [spent("seven_day_fable", 5)] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "a model-scoped weekly window blocks its own model",
    accounts: [{ windows: [spent("seven_day_fable", 5)] }],
    model: "claude-fable-5-2",
    expected: at(5),
  },
  {
    name: "no account of the driver",
    accounts: [{ driver: "codex", windows: [spent("five_hour", 1)] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  // regression: #30778 only the accounts the hub routes the model to can refill it
  {
    name: "an account of another driver the hub routes the model to counts",
    accounts: [
      { driver: "codex", models: ["gpt-5.6-sol"], windows: [spent("five_hour", 3)] },
      { models: ["claude-sonnet-4-6"], windows: [] },
    ],
    model: "gpt-5.6-sol",
    expected: at(3),
  },
  {
    name: "an account that lists no models is left out of an alias",
    accounts: [{ windows: [spent("five_hour", 1)] }, { models: [], windows: [] }],
    model: "opus",
    expected: at(1),
  },
  {
    name: "a hub thinking suffix routes by its base model",
    accounts: [
      { driver: "codex", models: ["gpt-5.2"], windows: [spent("five_hour", 3)] },
      { models: ["claude-sonnet-4-6"], windows: [] },
    ],
    model: "gpt-5.2(high)",
    expected: at(3),
  },
  {
    name: "an own-driver account whose model list was unread still counts",
    accounts: [
      { windows: [spent("five_hour", 1)] },
      {
        driver: "antigravity",
        models: ["claude-sonnet-4-6"],
        windows: [spent("3p-5h", 8)],
      },
    ],
    model: "claude-sonnet-4-6",
    expected: at(1),
  },
  {
    name: "ignores 100% windows scoped via modelIds to another model",
    accounts: [
      {
        models: ["claude-sonnet-4-6", "claude-opus-4-6"],
        windows: [
          {
            ...spent("session", 5),
            modelIds: ["claude-opus-4-6"],
          },
        ],
      },
    ],
    model: "claude-sonnet-4-6",
    expected: null,
  },
])("hub pool reset: $name", ({ accounts, model, expected }) => {
  expect(
    UsageLimitSources.hubPoolResetAt(
      [hub(accounts)],
      ProviderDriverKind.make("claudeAgent"),
      model,
      NOW,
    ),
  ).toBe(expected);
});

it.effect("the reset fallback refreshes its hub, and a stalled hub cannot hold the failure", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const roomLeft = { ...hub([{ windows: [spent("five_hour", 2)] }]), origin: "http://hub.test" };
    const cached = {
      ...roomLeft,
      accounts: roomLeft.accounts.map((account) => ({
        ...account,
        usageLimits: {
          ...account.usageLimits,
          windows: account.usageLimits.windows.map((window) => ({ ...window, usedPercent: 99 })),
        },
      })),
    };
    let current: ReadonlyArray<UsageLimitSourceSnapshot> = [cached];
    let refresh: Effect.Effect<void> = Effect.sync(() => {
      current = [roomLeft];
    });
    const lookup = UsageLimitSources.UsageLimitResetFallback.pipe(
      Effect.flatMap((fallback) =>
        fallback.resetAt(
          ProviderDriverKind.make("claudeAgent"),
          "http://hub.test",
          null,
          ProviderInstanceId.make("routed"),
        ),
      ),
      Effect.provide(
        UsageLimitSources.layerResetFallback.pipe(
          Layer.provide(
            ServerSettings.layerTest({
              providerInstances: {
                [ProviderInstanceId.make("routed")]: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  quotaMode: "linked_source",
                  linkedUsageSourceId: roomLeft.id,
                },
              },
              usageLimitSources: {
                [roomLeft.id]: {
                  kind: "cliproxy",
                  url: "http://management.test",
                  managementKey: "",
                  enabled: true,
                },
              },
            }),
          ),
          Layer.provide(
            Layer.mock(UsageLimitSources.UsageLimitSources)({
              current: Effect.sync(() => current),
              refreshSource: (id) => {
                expect(id).toBe(roomLeft.id);
                return Effect.suspend(() => refresh);
              },
              refresh: Effect.suspend(() => refresh),
            }),
          ),
        ),
      ),
    );
    // The last poll saw room; the account was spent after it.
    expect(yield* lookup).toBe(at(2));
    current = [cached];
    refresh = Effect.never;
    const stalled = yield* Effect.forkChild(lookup);
    yield* TestClock.adjust("5 seconds");
    expect(yield* Fiber.join(stalled)).toBeNull();
  }),
);

it.effect("workflows refresh the explicit gateway and discard its readings when it fails", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const window = spent("seven_day", 2);
    const credits = { availableCount: 2, nextExpiresAt: at(24), nextCreditId: "private-credit" };
    const provider: ServerProvider = {
      instanceId: ProviderInstanceId.make("native"),
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated", email: "subscriber@example.test" },
      checkedAt: at(0),
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: at(0),
        windows: [window],
        resetCredits: credits,
        credentialFingerprint: "private-fingerprint",
        externalUsage: { label: "Private", url: "https://quota.example.test" },
      },
    };
    const endpoint = "http://hub.test";
    const first = hub([
      { models: ["opus"], windows: [window] },
      { models: ["opus"], windows: [window] },
    ]);
    const good = {
      ...first,
      origin: endpoint,
      endpoint,
      accounts: first.accounts.map((account, index) => ({
        ...account,
        email: "hub-subscriber@example.test",
        usageLimits: {
          ...account.usageLimits,
          resetCredits: { ...credits, nextExpiresAt: at(index === 0 ? 24 : 12) },
        },
      })),
    };
    let current: readonly UsageLimitSourceSnapshot[] = [good];
    let refresh: Effect.Effect<void> = Effect.sync(() => {
      current = [
        { ...good, accounts: [], staleAccounts: good.accounts, error: "Could not list accounts." },
      ];
    });
    const gatewayId = ProviderInstanceId.make("gateway");
    const unknownId = ProviderInstanceId.make("unknown");
    const lookup = Effect.gen(function* () {
      const quota = yield* WorkflowQuota.WorkflowQuota;
      const read = yield* quota.read({ refresh: false });
      const { label: _, ...compact } = window;
      const balance = { availableCount: 2, nextExpiresAt: at(24) };
      expect(read).toEqual([
        {
          instanceId: "native",
          driver: "claudeAgent",
          status: "known",
          checkedAt: at(0),
          windows: [compact],
          resetCredits: balance,
        },
        {
          instanceId: "gateway",
          driver: "claudeAgent",
          status: "known",
          checkedAt: at(0),
          windows: [],
          resetCredits: { availableCount: 4, nextExpiresAt: at(12) },
          pool: {
            incomplete: false,
            readings: [at(24), at(12)].map((nextExpiresAt) => ({
              driver: "claudeAgent",
              models: ["opus"],
              count: 1,
              checkedAt: at(0),
              windows: [compact],
              resetCredits: { availableCount: 2, nextExpiresAt },
            })),
          },
        },
        {
          instanceId: "unknown",
          driver: "antigravity",
          status: "unknown",
          checkedAt: null,
          windows: [],
        },
      ]);
      const failed = yield* quota.read({ instanceIds: [gatewayId] });
      expect(current[0]?.error).toBeDefined();
      expect(failed).toEqual([
        {
          instanceId: "gateway",
          driver: "claudeAgent",
          status: "unknown",
          checkedAt: null,
          windows: [],
        },
      ]);
      refresh = Effect.never;
      const stalled = yield* Effect.forkChild(
        quota.read({ instanceIds: [gatewayId] }).pipe(Effect.uninterruptible),
      );
      yield* TestClock.adjust("10 seconds");
      expect(yield* Fiber.join(stalled)).toEqual(failed);
    });
    yield* lookup.pipe(
      Effect.provide(
        WorkflowQuota.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
              Layer.mock(ProjectService.ProjectService)({}),
              ServerSettings.layerTest({
                providerInstances: {
                  [gatewayId]: {
                    driver: provider.driver,
                    quotaMode: "linked_source",
                    linkedUsageSourceId: good.id,
                  },
                },
                usageLimitSources: {
                  [good.id]: {
                    kind: "cliproxy",
                    url: "http://management.test",
                    managementKey: "",
                    enabled: true,
                  },
                },
              }),
            ),
          ),
          Layer.provide(
            ProviderRegistryMock.layer([
              provider,
              {
                ...provider,
                instanceId: gatewayId,
                auth: { status: "authenticated", endpoint },
                quotaMode: "linked_source",
                linkedUsageSourceId: good.id,
                usageLimits: undefined,
              },
              {
                ...provider,
                instanceId: unknownId,
                driver: ProviderDriverKind.make("antigravity"),
                usageLimits: undefined,
              },
              { ...provider, instanceId: ProviderInstanceId.make("disabled"), enabled: false },
            ]),
          ),
          Layer.provide(
            Layer.mock(UsageLimitSources.UsageLimitSources)({
              current: Effect.sync(() => current),
              refreshSource: (id) => {
                expect(id).toBe(good.id);
                return Effect.suspend(() => refresh);
              },
              refresh: Effect.suspend(() => refresh),
            }),
          ),
        ),
      ),
    );
  }),
);

it.effect(
  "refreshes only stale or unread linked sources when refreshStaleSources is true with refresh: false",
  () =>
    Effect.gen(function* () {
      const freshId = UsageLimitSourceId.make("fresh-hub");
      const staleId = UsageLimitSourceId.make("stale-hub");
      const freshEndpoint = "http://fresh.test";
      const staleEndpoint = "http://stale.test";
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const makeSnapshot = (
        id: UsageLimitSourceId,
        endpoint: string,
        unreadProviders?: readonly string[],
      ): UsageLimitSourceSnapshot => ({
        id,
        kind: "cliproxy",
        label: id,
        endpoint,
        checkedAt: nowIso,
        accounts: [
          {
            id: `${id}-acct`,
            driver: ProviderDriverKind.make("claudeAgent"),
            usageLimits: {
              checkedAt: nowIso,
              windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 10 }],
            },
          },
        ],
        ...(unreadProviders === undefined ? {} : { unreadProviders }),
      });

      let current: readonly UsageLimitSourceSnapshot[] = [
        makeSnapshot(freshId, freshEndpoint),
        makeSnapshot(staleId, staleEndpoint, ["devin"]),
      ];
      const sourceRefreshes: UsageLimitSourceId[] = [];
      let providerRefreshes = 0;

      const freshProviderId = ProviderInstanceId.make("fresh-provider");
      const staleProviderId = ProviderInstanceId.make("stale-provider");
      const baseProvider: ServerProvider = {
        instanceId: freshProviderId,
        driver: ProviderDriverKind.make("claudeAgent"),
        installed: true,
        enabled: true,
        status: "ready",
        availability: "available",
        auth: { status: "authenticated", endpoint: freshEndpoint },
        version: null,
        checkedAt: nowIso,
        models: [],
        slashCommands: [],
        skills: [],
      };

      const layer = WorkflowQuota.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
            Layer.mock(ProjectService.ProjectService)({}),
            ServerSettings.layerTest({
              providerInstances: {
                [freshProviderId]: {
                  driver: baseProvider.driver,
                  quotaMode: "linked_source",
                  linkedUsageSourceId: freshId,
                },
                [staleProviderId]: {
                  driver: baseProvider.driver,
                  quotaMode: "linked_source",
                  linkedUsageSourceId: staleId,
                },
              },
              usageLimitSources: {
                [freshId]: {
                  kind: "cliproxy",
                  url: freshEndpoint,
                  managementKey: "",
                  enabled: true,
                },
                [staleId]: {
                  kind: "cliproxy",
                  url: staleEndpoint,
                  managementKey: "",
                  enabled: true,
                },
              },
            }),
          ),
        ),
        Layer.provide(
          ProviderRegistryMock.layer(
            [
              {
                ...baseProvider,
                instanceId: freshProviderId,
                auth: { status: "authenticated", endpoint: freshEndpoint },
                quotaMode: "linked_source",
                linkedUsageSourceId: freshId,
              },
              {
                ...baseProvider,
                instanceId: staleProviderId,
                auth: { status: "authenticated", endpoint: staleEndpoint },
                quotaMode: "linked_source",
                linkedUsageSourceId: staleId,
              },
            ],
            {
              refreshUsageLimits: () =>
                Effect.sync(() => {
                  providerRefreshes++;
                }),
            },
          ),
        ),
        Layer.provide(
          Layer.mock(UsageLimitSources.UsageLimitSources)({
            current: Effect.sync(() => current),
            refreshSource: (id) =>
              Effect.sync(() => {
                sourceRefreshes.push(id);
                if (id === staleId) {
                  current = [
                    makeSnapshot(freshId, freshEndpoint),
                    makeSnapshot(staleId, staleEndpoint),
                  ];
                }
              }),
            refresh: Effect.void,
          }),
        ),
      );

      yield* Effect.gen(function* () {
        const quota = yield* WorkflowQuota.WorkflowQuota;
        // Cache-only read without refreshStaleSources must stay strictly cached.
        const cachedOnly = yield* quota.read({ refresh: false });
        expect(providerRefreshes).toBe(0);
        expect(sourceRefreshes).toEqual([]);
        expect(
          cachedOnly.find((entry) => entry.instanceId === staleProviderId)?.pool?.incomplete,
        ).toBe(true);

        // Opt-in refreshStaleSources refreshes only the unread/stale source.
        const refreshed = yield* quota.read({ refresh: false, refreshStaleSources: true });
        expect(providerRefreshes).toBe(0);
        expect(sourceRefreshes).toEqual([staleId]);
        expect(
          refreshed.find((entry) => entry.instanceId === staleProviderId)?.pool?.incomplete,
        ).toBe(false);

        // A single failed-probe or aged routable account still triggers stale refresh when maxAgeMs is tight.
        const freshSnapshot = makeSnapshot(freshId, freshEndpoint);
        const templateAccount = freshSnapshot.accounts[0]!;
        current = [
          {
            ...freshSnapshot,
            accounts: [
              ...freshSnapshot.accounts,
              {
                ...templateAccount,
                id: "acct-probe-failed",
                email: "failed@example.com",
                models: ["gpt-5.4"],
                usageLimits: {
                  checkedAt: templateAccount.usageLimits.checkedAt ?? "2026-12-01T00:00:00.000Z",
                  windows: [],
                  unavailable: { reason: "probeFailed", message: "HTTP 502" },
                },
              },
            ],
          },
          makeSnapshot(staleId, staleEndpoint),
        ];
        yield* quota.read({ refresh: false, refreshStaleSources: true, maxAgeMs: 60_000 });
        expect(sourceRefreshes).toEqual([staleId, freshId]);
      }).pipe(Effect.provide(layer));
    }),
);
