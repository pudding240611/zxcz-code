import { assert, it } from "@effect/vitest";
import * as Config from "effect/Config";
import * as Option from "effect/Option";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import {
  hostedAppUrlConfig,
  hostedAppUrlRequiredConfig,
  makeCloudCliOAuthConfig,
  makeRelayUrlConfig,
  resolveRelayClientTracingConfig,
} from "./publicConfig.ts";

const provideEnv = (env: Readonly<Record<string, string>>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

it.effect("rejects an insecure runtime relay URL override", () =>
  makeRelayUrlConfig("https://embedded.example.test").pipe(
    provideEnv({ ZXCZ_RELAY_URL: "http://runtime.example.test" }),
    Effect.flip,
  ),
);

it.effect("requires an explicit hosted origin for login and agent approval", () =>
  Effect.gen(function* () {
    assert.isTrue(Option.isNone(yield* hostedAppUrlConfig.pipe(Config.option)));
    const error = yield* hostedAppUrlRequiredConfig.pipe(Effect.flip);
    assert.include(error.message, "ZXCZ_HOSTED_APP_URL");
    assert.notInclude(error.message, "T3CODE_HOSTED_APP_URL");
    assert.include(error.message, "disabled");
    assert.equal(
      yield* hostedAppUrlRequiredConfig.pipe(
        provideEnv({ ZXCZ_HOSTED_APP_URL: "https://workspace.example/" }),
      ),
      "https://workspace.example",
    );
    assert.equal(
      yield* hostedAppUrlRequiredConfig.pipe(
        provideEnv({
          ZXCZ_HOSTED_APP_URL: "https://zxcz.example/",
          T3CODE_HOSTED_APP_URL: "https://workspace.example/",
        }),
      ),
      "https://zxcz.example",
    );
    assert.isTrue(
      Option.isNone(
        yield* hostedAppUrlConfig.pipe(
          Config.option,
          provideEnv({
            ZXCZ_HOSTED_APP_URL: "   ",
            T3CODE_HOSTED_APP_URL: "https://workspace.example/",
          }),
        ),
      ),
    );
  }).pipe(provideEnv({})),
);

it.effect("rejects malformed or insecure hosted app URLs", () =>
  Effect.gen(function* () {
    for (const value of [
      "app.t3.codes",
      "http://app.t3.codes",
      "https://app.t3.codes/nested",
      "https://user:pass@app.t3.codes",
      "https://app.t3.codes?alias=true",
    ]) {
      const result = yield* hostedAppUrlConfig.pipe(
        provideEnv({ ZXCZ_HOSTED_APP_URL: value }),
        Effect.result,
      );
      assert.isTrue(Result.isFailure(result), value);
    }
  }),
);

it.effect("derives direct Clerk OAuth endpoints from statically injected public config", () =>
  Effect.gen(function* () {
    const config = yield* makeCloudCliOAuthConfig({
      clerkPublishableKeyFallback: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
      clerkCliOAuthClientIdFallback: "oauth_client_embedded",
    }).pipe(provideEnv({}));

    assert.deepEqual(config, {
      tokenEndpoint: "https://clerk.example.test/oauth/token",
      deviceAuthorizationEndpoint: "https://clerk.example.test/oauth/device_authorization",
      clientId: "oauth_client_embedded",
      loopbackPort: 34338,
      redirectUri: "http://127.0.0.1:34338/callback",
      scopes: ["openid", "profile", "email", "offline_access"],
    });
  }),
);

it("product opt-out disables relay tracing with either built-in or runtime credentials", () => {
  const fallback = {
    tracesUrl: "https://embedded.example.test/v1/traces",
    tracesDataset: "embedded-dataset",
    tracesToken: "embedded-token",
  };
  const env = {
    ZXCZ_TELEMETRY_ENABLED: "false",
    ZXCZ_OTEL_SDK_DISABLED: "false",
  };

  assert.equal(resolveRelayClientTracingConfig(env, fallback), null);
  assert.equal(
    resolveRelayClientTracingConfig(
      {
        ...env,
        ZXCZ_RELAY_CLIENT_OTLP_TRACES_URL: "https://runtime.example.test/v1/traces",
        ZXCZ_RELAY_CLIENT_OTLP_TRACES_DATASET: "runtime-dataset",
        ZXCZ_RELAY_CLIENT_OTLP_TRACES_TOKEN: "runtime-token",
      },
      fallback,
    ),
    null,
  );
});

it.effect("reads nonblank ZXCZ_* cloud config vars and ignores legacy T3CODE_* fallbacks", () =>
  Effect.gen(function* () {
    assert.equal(
      yield* makeRelayUrlConfig("https://embedded.example.test").pipe(
        provideEnv({
          ZXCZ_RELAY_URL: "https://zxcz-relay.example.test",
          T3CODE_RELAY_URL: "https://legacy-relay.example.test",
        }),
      ),
      "https://zxcz-relay.example.test",
    );
    assert.equal(
      yield* makeRelayUrlConfig("https://embedded.example.test").pipe(
        provideEnv({
          ZXCZ_RELAY_URL: "  ",
          T3CODE_RELAY_URL: "https://legacy-relay.example.test",
        }),
      ),
      "https://embedded.example.test",
    );
    assert.equal(
      yield* makeRelayUrlConfig("https://embedded.example.test").pipe(
        provideEnv({ ZXCZ_RELAY_URL: " ", T3CODE_RELAY_URL: "" }),
      ),
      "https://embedded.example.test",
    );
    assert.isTrue(
      Result.isFailure(
        yield* makeRelayUrlConfig("https://embedded.example.test").pipe(
          provideEnv({
            ZXCZ_RELAY_URL: "http://insecure.example.test",
            T3CODE_RELAY_URL: "https://legacy-relay.example.test",
          }),
          Effect.result,
        ),
      ),
    );

    const oauth = yield* makeCloudCliOAuthConfig({
      clerkPublishableKeyFallback: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
      clerkCliOAuthClientIdFallback: "oauth_client_embedded",
    }).pipe(
      provideEnv({
        ZXCZ_CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsuenhjei50ZXN0JA==",
        T3CODE_CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
        ZXCZ_CLERK_CLI_OAUTH_CLIENT_ID: "  ",
        T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_client_legacy",
      }),
    );
    assert.equal(oauth.tokenEndpoint, "https://clerk.zxcz.test/oauth/token");
    assert.equal(oauth.clientId, "oauth_client_embedded");

    assert.deepEqual(
      resolveRelayClientTracingConfig(
        {
          ZXCZ_TELEMETRY_ENABLED: "true",
          ZXCZ_RELAY_CLIENT_OTLP_TRACES_URL: "https://zxcz.example.test/v1/traces",
          T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: "https://legacy.example.test/v1/traces",
          ZXCZ_RELAY_CLIENT_OTLP_TRACES_DATASET: "zxcz-dataset",
          T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET: "legacy-dataset",
          ZXCZ_RELAY_CLIENT_OTLP_TRACES_TOKEN: "zxcz-token",
          T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN: "legacy-token",
        },
        { tracesUrl: "", tracesDataset: "", tracesToken: "" },
      ),
      {
        tracesUrl: "https://zxcz.example.test/v1/traces",
        tracesDataset: "zxcz-dataset",
        tracesToken: "zxcz-token",
      },
    );
  }),
);
