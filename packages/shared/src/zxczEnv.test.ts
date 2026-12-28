import { assert, describe, it } from "@effect/vitest";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import {
  optionalZxczConfig,
  optionalZxczConfigWithVariable,
  readZxczEnv,
  zxczConfig,
  zxczConfigWithDefault,
  zxczEnvName,
} from "./zxczEnv.ts";

const provideEnv = (env: Readonly<Record<string, string>>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

describe("zxczEnv", () => {
  it("reads nonblank ZXCZ_ values without trimming and ignores T3CODE_", () => {
    assert.equal(zxczEnvName("HOME"), "ZXCZ_HOME");
    assert.equal(readZxczEnv({ T3CODE_HOME: "/legacy" }, "HOME"), undefined);
    assert.equal(readZxczEnv({ ZXCZ_HOME: "/new ", T3CODE_HOME: "/legacy" }, "HOME"), "/new ");
    assert.equal(readZxczEnv({ ZXCZ_HOME: "  \t ", T3CODE_HOME: "/legacy" }, "HOME"), undefined);
    assert.equal(readZxczEnv({ ZXCZ_HOME: "   " }, "HOME"), undefined);
  });

  it.effect("reads Effect Config from ZXCZ_ only and treats blank values as unset", () =>
    Effect.gen(function* () {
      const port = optionalZxczConfig("PORT", Config.Port);
      const lan = zxczConfigWithDefault("LAN", Config.Boolean, false);
      const required = zxczConfig("HOSTED_APP_URL", Config.NonEmptyString);
      const traceUrl = optionalZxczConfigWithVariable("OTLP_TRACES_URL", Config.String);

      assert.deepEqual(yield* port.pipe(provideEnv({})), Option.none());
      assert.deepEqual(yield* port.pipe(provideEnv({ T3CODE_PORT: "3773" })), Option.none());
      assert.deepEqual(yield* port.pipe(provideEnv({ ZXCZ_PORT: "4111" })), Option.some(4111));
      assert.deepEqual(
        yield* port.pipe(provideEnv({ ZXCZ_PORT: "   ", T3CODE_PORT: "3773" })),
        Option.none(),
      );
      assert.equal(yield* lan.pipe(provideEnv({ ZXCZ_LAN: "  ", T3CODE_LAN: "true" })), false);
      assert.equal(yield* lan.pipe(provideEnv({ ZXCZ_LAN: "true" })), true);
      assert.deepEqual(
        yield* required.pipe(Config.option, provideEnv({ ZXCZ_HOSTED_APP_URL: " " })),
        Option.none(),
      );
      assert.deepEqual(
        yield* traceUrl.pipe(provideEnv({ ZXCZ_OTLP_TRACES_URL: "http://new" })),
        Option.some({ value: "http://new", variable: "ZXCZ_OTLP_TRACES_URL" }),
      );
      assert.deepEqual(
        yield* traceUrl.pipe(
          provideEnv({ ZXCZ_OTLP_TRACES_URL: " ", T3CODE_OTLP_TRACES_URL: "http://old" }),
        ),
        Option.none(),
      );
      assert.isTrue(
        Result.isFailure(yield* port.pipe(provideEnv({ ZXCZ_PORT: "bad" }), Effect.result)),
      );
    }),
  );
});
