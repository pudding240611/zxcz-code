import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as FeatureFlags from "./FeatureFlags.ts";
import * as HostProcess from "./HostProcess.ts";

it.effect("resolves T3CODE_FEATURE_FLAGS lists", () =>
  Effect.gen(function* () {
    const cases: ReadonlyArray<
      readonly [string | undefined, Partial<FeatureFlags.FeatureFlagValues>]
    > = [
      [undefined, {}],
      [" tanstack_source , secret_providers=1 ", { tanstackSource: true, secretProviders: true }],
      [
        "tanstack_source=0,github_app_client_id=Iv23=x",
        { githubAppClientId: Option.some("Iv23=x") },
      ],
      ["tanstack_source,typo_flag", { tanstackSource: true }],
      // One bad value turns every flag off rather than failing startup.
      ["tanstack_source,secret_providers=maybe", {}],
    ];
    for (const [list, expected] of cases) {
      assert.deepStrictEqual(yield* FeatureFlags.resolve(list), {
        secretProviders: false,
        tanstackSource: false,
        githubAppClientId: Option.none(),
        ...expected,
      });
    }
  }),
);

it.effect(
  "FeatureFlags.layer prefers nonblank ZXCZ_FEATURE_FLAGS and falls back to T3CODE_FEATURE_FLAGS",
  () =>
    Effect.gen(function* () {
      const fromZxcz = yield* FeatureFlags.FeatureFlags.pipe(
        Effect.provide(FeatureFlags.layer),
        Effect.provideService(HostProcess.Environment, {
          ZXCZ_FEATURE_FLAGS: "secret_providers",
          T3CODE_FEATURE_FLAGS: "tanstack_source",
        }),
      );
      assert.isTrue(fromZxcz.secretProviders);
      assert.isFalse(fromZxcz.tanstackSource);

      const fromFallback = yield* FeatureFlags.FeatureFlags.pipe(
        Effect.provide(FeatureFlags.layer),
        Effect.provideService(HostProcess.Environment, {
          ZXCZ_FEATURE_FLAGS: " \t ",
          T3CODE_FEATURE_FLAGS: "tanstack_source",
        }),
      );
      assert.isFalse(fromFallback.secretProviders);
      assert.isTrue(fromFallback.tanstackSource);
    }),
);
