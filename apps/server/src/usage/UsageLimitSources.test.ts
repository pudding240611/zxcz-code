import { NodeHttpServer } from "@effect/platform-node";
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
import * as Ref from "effect/Ref";
import {
  HttpClient,
  HttpClientResponse,
  HttpRouter,
  HttpServer,
  HttpServerResponse,
} from "effect/http";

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
      Layer.succeed(UsageLimitSources.HttpQuotaHostResolver, {
        lookup: () => Effect.succeed([{ address: "198.51.100.10" }]),
      }),
      NodeCrypto.layer,
      ResetCreditCoordinator.layerTest,
    ]),
  );
});

it.effect(
  "probes openai_billing relays in parallel with normalized URLs, finite clamped math, and SSRF guards",
  () => {
    const relayId = ProviderInstanceId.make("relay-openai");
    const okSource = UsageLimitSourceId.make("relay-ok");
    const expiredSource = UsageLimitSourceId.make("relay-expired");
    const zeroLimitSource = UsageLimitSourceId.make("relay-zero");
    const unlimitedSource = UsageLimitSourceId.make("relay-unlimited");
    const overdrawnSource = UsageLimitSourceId.make("relay-overdrawn");
    const noKeySource = UsageLimitSourceId.make("relay-nokey");
    const querySource = UsageLimitSourceId.make("relay-query");
    const metadataSource = UsageLimitSourceId.make("relay-metadata");
    const rebindSource = UsageLimitSourceId.make("relay-rebind");
    const loopbackSource = UsageLimitSourceId.make("relay-loopback");
    const seenUrls: string[] = [];

    const client = HttpClient.make((request, url) =>
      Effect.sync(() => {
        seenUrls.push(url.href);
        if (url.hostname === "ok.relay.test") {
          expect(request.headers.authorization).toBe("Bearer sk-ok");
          if (url.pathname === "/proxy/v1/dashboard/billing/subscription") {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ hard_limit_usd: 100, access_until: 0 }),
            );
          }
          expect(url.pathname).toBe("/proxy/v1/dashboard/billing/usage");
          expect(url.searchParams.get("start_date")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
          expect(url.searchParams.get("end_date")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
          // 2500 cents = $25 used -> $75 remaining (25%).
          return HttpClientResponse.fromWeb(request, Response.json({ total_usage: 2500 }));
        }
        if (url.hostname === "expired.relay.test") {
          return HttpClientResponse.fromWeb(
            request,
            Response.json(
              url.pathname.endsWith("/subscription")
                ? { hard_limit_usd: 50, access_until: 1_700_000_000 }
                : { total_usage: 0 },
            ),
          );
        }
        if (url.hostname === "zero.relay.test") {
          return HttpClientResponse.fromWeb(
            request,
            Response.json(
              url.pathname.endsWith("/subscription") ? { hard_limit_usd: 0 } : { total_usage: 100 },
            ),
          );
        }
        if (url.hostname === "unlimited.relay.test") {
          return HttpClientResponse.fromWeb(
            request,
            Response.json(
              url.pathname.endsWith("/subscription")
                ? { system_hard_limit_usd: 100_000_000 }
                : { total_usage: 500 },
            ),
          );
        }
        if (url.hostname === "overdrawn.relay.test") {
          return HttpClientResponse.fromWeb(
            request,
            Response.json(
              url.pathname.endsWith("/subscription")
                ? { hard_limit_usd: 10 }
                : { total_usage: 1500 },
            ),
          );
        }
        if (url.hostname === "127.0.0.1") {
          return HttpClientResponse.fromWeb(
            request,
            Response.json(
              url.pathname.endsWith("/subscription")
                ? { hard_limit_usd: 20 }
                : { total_usage: 500 },
            ),
          );
        }
        return HttpClientResponse.fromWeb(request, Response.json({}, { status: 404 }));
      }),
    );

    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-24T12:00:00.000Z"));
      const sources = yield* UsageLimitSources.make;
      yield* sources.refresh;
      const byId = new Map((yield* sources.current).map((item) => [item.id, item]));

      expect(byId.get(okSource)?.quotaAccounts).toEqual([
        {
          id: okSource,
          label: "ok.relay.test",
          providerInstanceId: relayId,
          remainingBalanceUsd: 75,
          totalBalanceUsd: 100,
          windows: [{ id: "balance", kind: "other", label: "Balance", usedPercent: 25 }],
        },
      ]);
      // Expired access_until must omit resetsAt so routing never treats it as resetPassed.
      expect(byId.get(expiredSource)?.quotaAccounts?.[0]).toEqual({
        id: expiredSource,
        label: "expired.relay.test",
        remainingBalanceUsd: 0,
        totalBalanceUsd: 50,
        windows: [{ id: "balance", kind: "other", label: "Balance", usedPercent: 100 }],
      });
      expect(byId.get(zeroLimitSource)?.quotaAccounts?.[0]).toMatchObject({
        remainingBalanceUsd: 0,
        totalBalanceUsd: 0,
        windows: [{ usedPercent: 100 }],
      });
      expect(byId.get(unlimitedSource)?.quotaAccounts?.[0]).toEqual({
        id: unlimitedSource,
        label: "unlimited.relay.test",
        windows: [{ id: "balance", kind: "other", label: "Balance", usedPercent: 0 }],
      });
      expect(byId.get(overdrawnSource)?.quotaAccounts?.[0]).toMatchObject({
        remainingBalanceUsd: 0,
        totalBalanceUsd: 10,
        windows: [{ usedPercent: 100 }],
      });
      expect(byId.get(noKeySource)?.error).toBe("No management key configured.");
      expect(byId.get(querySource)?.error).toBe("Invalid HTTP quota source URL.");
      expect(byId.get(metadataSource)?.error).toBe("Blocked HTTP quota source URL.");
      expect(byId.get(rebindSource)?.error).toBe("Blocked HTTP quota source URL.");
      expect(byId.get(loopbackSource)?.quotaAccounts?.[0]).toMatchObject({
        remainingBalanceUsd: 15,
        totalBalanceUsd: 20,
        windows: [{ usedPercent: 25 }],
      });
      expect(
        seenUrls.some((href) => href.includes("169.254") || href.includes("rebind.relay.test")),
      ).toBe(false);
    }).pipe(
      Effect.provide([
        Layer.succeed(SecretResolver.SecretResolver, {
          label: (provider) => Effect.succeed(provider),
          read: (references) => Effect.succeed(references.map(() => undefined)),
          invalidate: () => Effect.void,
        }),
        ServerSettings.layerTest({
          usageLimitSources: {
            [okSource]: {
              kind: "http",
              httpProtocol: "openai_billing",
              targetInstanceId: relayId,
              url: "https://ok.relay.test/proxy/v1/dashboard/billing/subscription/",
              managementKey: "sk-ok",
              enabled: true,
            },
            [expiredSource]: {
              kind: "http",
              httpProtocol: "openai_billing",
              url: "https://expired.relay.test/v1",
              managementKey: "sk-exp",
              enabled: true,
            },
            [zeroLimitSource]: {
              kind: "http",
              httpProtocol: "openai_billing",
              url: "https://zero.relay.test",
              managementKey: "sk-zero",
              enabled: true,
            },
            [unlimitedSource]: {
              kind: "http",
              httpProtocol: "openai_billing",
              url: "https://unlimited.relay.test",
              managementKey: "sk-unlim",
              enabled: true,
            },
            [overdrawnSource]: {
              kind: "http",
              httpProtocol: "openai_billing",
              url: "https://overdrawn.relay.test",
              managementKey: "sk-over",
              enabled: true,
            },
            [noKeySource]: {
              kind: "http",
              httpProtocol: "openai_billing",
              url: "https://nokey.relay.test",
              managementKey: "",
              enabled: true,
            },
            [querySource]: {
              kind: "http",
              httpProtocol: "openai_billing",
              url: "https://ok.relay.test/v1?foo=bar",
              managementKey: "sk-q",
              enabled: true,
            },
            [metadataSource]: {
              kind: "http",
              httpProtocol: "openai_billing",
              url: "http://[::ffff:169.254.169.254]/v1",
              managementKey: "sk-meta",
              enabled: true,
            },
            [rebindSource]: {
              kind: "http",
              httpProtocol: "openai_billing",
              url: "https://rebind.relay.test/v1",
              managementKey: "sk-rebind",
              enabled: true,
            },
            [loopbackSource]: {
              kind: "http",
              httpProtocol: "openai_billing",
              url: "http://127.0.0.1:3000/v1",
              managementKey: "sk-local",
              enabled: true,
            },
          },
        }),
        Layer.mock(BackgroundPolicy.BackgroundPolicy)({
          shouldRunScopeWork: () => Effect.succeed(false),
        }),
        Layer.succeed(HttpClient.HttpClient, client),
        Layer.succeed(UsageLimitSources.HttpQuotaHostResolver, {
          lookup: (hostname) =>
            Effect.succeed(
              hostname === "rebind.relay.test"
                ? [{ address: "169.254.169.254" }]
                : [{ address: "198.51.100.10" }],
            ),
        }),
        NodeCrypto.layer,
        ResetCreditCoordinator.layerTest,
      ]),
    );
  },
);

it.effect(
  "blocks DNS rebinding at socket connect and never follows HTTP redirects to metadata hosts",
  () =>
    Effect.gen(function* () {
      const hits: string[] = [];
      yield* HttpRouter.serve(
        Layer.mergeAll(
          HttpRouter.add(
            "GET",
            "/v1/dashboard/billing/subscription",
            Effect.sync(() => {
              hits.push("subscription");
              return HttpServerResponse.text(
                JSON.stringify({ hard_limit_usd: 100, access_until: 0 }),
                { contentType: "application/json" },
              );
            }),
          ),
          HttpRouter.add(
            "GET",
            "/v1/dashboard/billing/usage",
            Effect.sync(() => {
              hits.push("usage");
              return HttpServerResponse.text(JSON.stringify({ total_usage: 500 }), {
                contentType: "application/json",
              });
            }),
          ),
          HttpRouter.add(
            "GET",
            "/redirect-quota",
            Effect.sync(() => {
              hits.push("redirect");
              return HttpServerResponse.redirect("http://169.254.169.254/latest/meta-data/");
            }),
          ),
        ),
        { disableListenLog: true, disableLogger: true },
      ).pipe(Layer.build);
      const port = new URL(HttpServer.formatAddress((yield* HttpServer.HttpServer).address)).port;
      const rebindSource = UsageLimitSourceId.make("relay-rebind-socket");
      const redirectSource = UsageLimitSourceId.make("relay-redirect-socket");
      let lookupCount = 0;
      let rebound = false;

      const safeLookup = UsageLimitSources.makeSafeHttpQuotaLookup((hostname, _opts, cb) => {
        if (hostname === "rebind.socket.test") {
          lookupCount += 1;
          return cb(null, [
            {
              address: rebound ? "169.254.169.254" : "127.0.0.1",
              family: 4,
            },
          ]);
        }
        return cb(null, [{ address: "127.0.0.1", family: 4 }]);
      });

      const { firstById, secondById, reboundHits } = yield* Effect.gen(function* () {
        const sources = yield* UsageLimitSources.make;
        yield* sources.refresh;
        const firstById = new Map((yield* sources.current).map((item) => [item.id, item]));
        rebound = true;
        hits.length = 0;
        yield* sources.refresh;
        const secondById = new Map((yield* sources.current).map((item) => [item.id, item]));
        return { firstById, secondById, reboundHits: [...hits] };
      }).pipe(
        Effect.provide([
          UsageLimitSources.makeHttpQuotaClientLayer(safeLookup, { env: {} }),
          Layer.succeed(UsageLimitSources.HttpQuotaHostResolver, {
            lookup: () => Effect.succeed([{ address: "127.0.0.1" }]),
          }),
          Layer.succeed(SecretResolver.SecretResolver, {
            label: (provider) => Effect.succeed(provider),
            read: (references) => Effect.succeed(references.map(() => undefined)),
            invalidate: () => Effect.void,
          }),
          ServerSettings.layerTest({
            usageLimitSources: {
              [rebindSource]: {
                kind: "http",
                httpProtocol: "openai_billing",
                url: `http://rebind.socket.test:${port}/v1`,
                managementKey: "sk-rebind",
                enabled: true,
              },
              [redirectSource]: {
                kind: "http",
                url: `http://127.0.0.1:${port}/redirect-quota`,
                managementKey: "sk-redirect",
                enabled: true,
              },
            },
          }),
          Layer.mock(BackgroundPolicy.BackgroundPolicy)({
            shouldRunScopeWork: () => Effect.succeed(false),
          }),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("Expected HttpQuotaClient to be used")),
          ),
          NodeCrypto.layer,
          ResetCreditCoordinator.layerTest,
        ]),
      );

      expect(lookupCount).toBeGreaterThanOrEqual(4);
      expect(firstById.get(rebindSource)?.quotaAccounts?.[0]).toMatchObject({
        remainingBalanceUsd: 95,
        totalBalanceUsd: 100,
      });
      expect(secondById.get(rebindSource)?.error).toBe("Could not read the HTTP quota source.");
      expect(secondById.get(rebindSource)?.quotaAccounts).toBeUndefined();
      expect(secondById.get(redirectSource)?.error).toBe("Could not read the HTTP quota source.");
      expect(secondById.get(redirectSource)?.quotaAccounts).toBeUndefined();
      // Neither rebound billing call may reach the server, and redirect is never followed.
      expect(reboundHits).toContain("redirect");
      expect(reboundHits).not.toContain("subscription");
      expect(reboundHits).not.toContain("usage");
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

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

it.effect(
  "refreshes only opted-in auto-redeem CPA sources on idle background ticks when host work is allowed",
  () =>
    Effect.gen(function* () {
      const hostWorkAllowed = yield* Ref.make(true);
      const hits: string[] = [];
      const initialDone = yield* Deferred.make<void>();
      const tickHit = yield* Deferred.make<void>();

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* UsageLimitSources.make;
          yield* Deferred.await(initialDone);
          hits.length = 0;

          // Advance past the default providerHealthRefreshInterval (10 minutes) with no UI lease.
          yield* TestClock.adjust("11 minutes");
          yield* Deferred.await(tickHit);
          expect(hits).toEqual(["auto-redeem.test"]);

          // When host power is constrained, even opted-in auto-redeem sources do not poll.
          hits.length = 0;
          yield* Ref.set(hostWorkAllowed, false);
          yield* TestClock.adjust("11 minutes");
          yield* Effect.yieldNow;
          expect(hits).toEqual([]);
        }),
      ).pipe(
        Effect.provide([
          ServerSettings.layerTest({
            usageLimitSources: {
              [UsageLimitSourceId.make("auto-hub")]: {
                kind: "cliproxy",
                url: "https://auto-redeem.test",
                managementKey: "key-auto",
                enabled: true,
                autoRedeemResetCredits: true,
              },
              [UsageLimitSourceId.make("ui-only-hub")]: {
                kind: "cliproxy",
                url: "https://ui-only.test",
                managementKey: "key-ui",
                enabled: true,
                autoRedeemResetCredits: false,
              },
            },
          }),
          Layer.mock(BackgroundPolicy.BackgroundPolicy)({
            shouldRunScopeWork: () => Effect.succeed(false),
            shouldRunHostWork: Ref.get(hostWorkAllowed),
          }),
          Layer.mock(SecretResolver.SecretResolver)({
            read: () => Effect.succeed([]),
          }),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request, url) =>
              Effect.gen(function* () {
                hits.push(url.hostname);
                if (hits.includes("auto-redeem.test") && hits.includes("ui-only.test")) {
                  yield* Deferred.succeed(initialDone, undefined);
                } else if (yield* Deferred.isDone(initialDone)) {
                  yield* Deferred.succeed(tickHit, undefined);
                }
                return HttpClientResponse.fromWeb(request, Response.json({ files: [] }));
              }),
            ),
          ),
          NodeCrypto.layer,
          ResetCreditCoordinator.layerTest,
        ]),
      );
    }),
);

it.effect(
  "routes HTTP quota client through HTTP_PROXY and fails closed when ZXCZ_EGRESS_REQUIRE_PROXY=1 without proxy",
  () =>
    Effect.gen(function* () {
      const proxiedHits: Array<string> = [];
      yield* HttpRouter.serve(
        HttpRouter.add("GET", "/quota", (req) => {
          proxiedHits.push(req.url);
          return Effect.succeed(HttpServerResponse.jsonUnsafe({ accounts: [] }));
        }),
        { disableListenLog: true, disableLogger: true },
      ).pipe(Layer.build);
      const proxyPort = new URL(HttpServer.formatAddress((yield* HttpServer.HttpServer).address))
        .port;

      const proxiedClient = yield* UsageLimitSources.HttpQuotaClient.pipe(
        Effect.provide(
          UsageLimitSources.makeHttpQuotaClientLayer(undefined, {
            env: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` },
          }),
        ),
      );
      const res = yield* proxiedClient.get("http://quota.example.test/quota");
      expect(res.status).toBe(200);
      expect(proxiedHits.length).toBeGreaterThan(0);

      const failClosedClient = yield* UsageLimitSources.HttpQuotaClient.pipe(
        Effect.provide(
          UsageLimitSources.makeHttpQuotaClientLayer(undefined, {
            env: { ZXCZ_EGRESS_REQUIRE_PROXY: "1" },
          }),
        ),
      );
      const err = yield* Effect.flip(failClosedClient.get("http://quota.example.test/quota"));
      expect(err.reason._tag).toBe("TransportError");
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);
