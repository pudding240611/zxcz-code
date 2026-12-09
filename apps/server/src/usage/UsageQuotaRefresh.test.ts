import { expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";
import * as UsageQuotaRefresh from "./UsageQuotaRefresh.ts";

it.effect(
  "refreshes only the saved source and leaves ambiguous, paused and deleted routes idle",
  () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("routed");
      const driver = ProviderDriverKind.make("codex");
      const route = "https://route.test/team";
      const legacyId = UsageLimitSourceId.make("legacy");
      const explicitId = UsageLimitSourceId.make("explicit");
      const legacy = {
        kind: "cliproxy",
        url: `${route}/management.html`,
        enabled: true,
        managementKey: "",
      } as const;
      const sources = { [legacyId]: legacy };
      const calls: UsageLimitSourceId[] = [];
      const connected = yield* Deferred.make<void>();
      const provider = {
        instanceId,
        driver,
        enabled: true,
        auth: { status: "authenticated", endpoint: `${route}/v1/` },
      } as ServerProvider;
      yield* Effect.gen(function* () {
        const refresh = yield* UsageQuotaRefresh.make;
        const save = yield* UsageQuotaRefresh.makeUpdateProviderInstance;
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* refresh({ providerInstanceId: instanceId });
        yield* settings.updateSettings({ usageLimitSources: { [explicitId]: legacy } });
        yield* refresh({ providerInstanceId: instanceId });
        expect(calls).toEqual([legacyId]);
        const linked = yield* save(
          {
            operation: "usagePolicy",
            instanceId,
            driver,
            linkedUsageSourceId: explicitId,
          },
          { usageLimitSources: { [explicitId]: { ...legacy, url: "https://management.test" } } },
        );
        expect(linked.providerInstances[instanceId]).toMatchObject({
          linkedUsageSourceId: explicitId,
          linkedUsageSourceEndpoint: route,
          quotaMode: "linked_source",
        });
        yield* Deferred.await(connected);
        yield* refresh({ providerInstanceId: instanceId });
        yield* settings.updateSettings({
          usageLimitSources: { [explicitId]: { operation: "setPolicy", enabled: false } },
        });
        yield* refresh({ providerInstanceId: instanceId });
        yield* settings.updateSettings({ usageLimitSources: { [explicitId]: null } });
        yield* refresh({ providerInstanceId: instanceId });
        expect(calls).toEqual([legacyId, explicitId, explicitId]);
      }).pipe(
        Effect.provide([
          ServerSettings.layerTest({
            providerInstances: { [instanceId]: { driver } },
            usageLimitSources: sources,
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([provider]),
            refreshUsageLimits: () => Effect.void,
          }),
          Layer.mock(UsageLimitSources.UsageLimitSources)({
            refreshSource: (id) =>
              Effect.gen(function* () {
                calls.push(id);
                if (id === explicitId) yield* Deferred.succeed(connected, undefined);
              }),
          }),
        ]),
      );
    }),
);

it.effect("shares the environment refresh and releases a new configuration generation", () =>
  Effect.gen(function* () {
    const sourceId = UsageLimitSourceId.make("hub");
    const config = {
      kind: "http",
      enabled: true,
      url: "https://quota.test",
      managementKey: "",
    } as const;
    const started = yield* Deferred.make<void>();
    const completedNewRun = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let calls = 0;
    yield* Effect.gen(function* () {
      const refresh = yield* UsageQuotaRefresh.make;
      const first = yield* refresh({}).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const second = yield* refresh({}).pipe(Effect.forkChild({ startImmediately: true }));
      expect(calls).toBe(1);
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ usageLimitSources: { [sourceId]: config } });
      const third = yield* refresh({}).pipe(Effect.forkChild);
      yield* Deferred.await(completedNewRun);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.joinAll([first, second, third]);
      expect(calls).toBe(2);
    }).pipe(
      Effect.provide([
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
          refreshUsageLimits: () => Effect.void,
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({
          refresh: Effect.gen(function* () {
            calls += 1;
            if (calls > 1) return yield* Deferred.succeed(completedNewRun, undefined);
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
          }).pipe(Effect.asVoid),
        }),
      ]),
    );
  }).pipe(Effect.provide(ServerSettings.layerTest())),
);
