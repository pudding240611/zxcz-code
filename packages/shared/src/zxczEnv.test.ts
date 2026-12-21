import { assert, describe, it } from "@effect/vitest";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import {
  legacyT3CodeEnvName,
  optionalZxczConfig,
  optionalZxczConfigWithVariable,
  preferredZxczEnvValue,
  readZxczEnv,
  readZxczEnvName,
  zxczConfig,
  zxczConfigWithDefault,
  zxczEnvName,
} from "./zxczEnv.ts";

const provideEnv = (env: Readonly<Record<string, string>>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

describe("zxczEnv", () => {
  it("prefers nonblank ZXCZ_ values and falls back to T3CODE_ without trimming", () => {
    assert.equal(zxczEnvName("HOME"), "ZXCZ_HOME");
    assert.equal(legacyT3CodeEnvName("HOME"), "T3CODE_HOME");
    assert.equal(preferredZxczEnvValue(undefined, "/legacy/home "), "/legacy/home ");
    assert.equal(preferredZxczEnvValue("/zxcz/home ", "/legacy/home"), "/zxcz/home ");
    assert.equal(preferredZxczEnvValue(" \t\n ", "/legacy/home"), "/legacy/home");
    assert.equal(preferredZxczEnvValue("   ", "   "), undefined);
    assert.equal(readZxczEnv({ T3CODE_HOME: "/legacy" }, "HOME"), "/legacy");
    assert.equal(readZxczEnv({ ZXCZ_HOME: "/new", T3CODE_HOME: "/legacy" }, "HOME"), "/new");
    assert.equal(readZxczEnv({ ZXCZ_HOME: "  \t ", T3CODE_HOME: "/legacy" }, "HOME"), "/legacy");
    assert.equal(readZxczEnv({ ZXCZ_HOME: "   ", T3CODE_HOME: "" }, "HOME"), undefined);
    assert.equal(
      readZxczEnvName({ NEW_VAR: " ", OLD_VAR: "value" }, "NEW_VAR", "OLD_VAR"),
      "value",
    );
  });

  it.effect("reads Effect Config with legacy fallback, ZXCZ_ precedence, and blank fallback", () =>
    Effect.gen(function* () {
      const port = optionalZxczConfig("PORT", Config.Port);
      const lan = zxczConfigWithDefault("LAN", Config.Boolean, false);
      const required = zxczConfig("HOSTED_APP_URL", Config.NonEmptyString);
      const traceUrl = optionalZxczConfigWithVariable("OTLP_TRACES_URL", Config.String);

      assert.deepEqual(yield* port.pipe(provideEnv({})), Option.none());
      assert.deepEqual(yield* port.pipe(provideEnv({ T3CODE_PORT: "3773" })), Option.some(3773));
      assert.deepEqual(
        yield* port.pipe(provideEnv({ ZXCZ_PORT: "4111", T3CODE_PORT: "3773" })),
        Option.some(4111),
      );
      assert.deepEqual(
        yield* port.pipe(provideEnv({ ZXCZ_PORT: "   ", T3CODE_PORT: "3773" })),
        Option.some(3773),
      );
      assert.deepEqual(
        yield* port.pipe(provideEnv({ ZXCZ_PORT: " ", T3CODE_PORT: "" })),
        Option.none(),
      );
      assert.equal(yield* lan.pipe(provideEnv({ ZXCZ_LAN: "  ", T3CODE_LAN: "true" })), true);
      assert.equal(yield* lan.pipe(provideEnv({ ZXCZ_LAN: "false", T3CODE_LAN: "true" })), false);
      assert.deepEqual(
        yield* required.pipe(
          Config.option,
          provideEnv({ ZXCZ_HOSTED_APP_URL: " ", T3CODE_HOSTED_APP_URL: "" }),
        ),
        Option.none(),
      );
      assert.deepEqual(
        yield* traceUrl.pipe(
          provideEnv({ ZXCZ_OTLP_TRACES_URL: "http://new", T3CODE_OTLP_TRACES_URL: "http://old" }),
        ),
        Option.some({ value: "http://new", variable: "ZXCZ_OTLP_TRACES_URL" }),
      );
      assert.deepEqual(
        yield* traceUrl.pipe(
          provideEnv({ ZXCZ_OTLP_TRACES_URL: " ", T3CODE_OTLP_TRACES_URL: "http://old" }),
        ),
        Option.some({ value: "http://old", variable: "T3CODE_OTLP_TRACES_URL" }),
      );
      assert.isTrue(
        Result.isFailure(
          yield* port.pipe(provideEnv({ ZXCZ_PORT: "bad", T3CODE_PORT: "3773" }), Effect.result),
        ),
      );
    }),
  );
});
