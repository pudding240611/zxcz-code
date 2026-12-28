import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as DesktopConfig from "./DesktopConfig.ts";

const readConfig = (env: Readonly<Record<string, string | undefined>>) =>
  DesktopConfig.DesktopConfig.pipe(Effect.provide(DesktopConfig.layerTest(env)));

describe("DesktopConfig", () => {
  it.effect("reads ZXCZ_* variables", () =>
    Effect.gen(function* () {
      const config = yield* readConfig({
        ZXCZ_HOME: " /zxcz/home ",
        ZXCZ_PORT: "4111",
        ZXCZ_DESKTOP_APP_USER_MODEL_ID: "zxcz.app.id",
        ZXCZ_DEV_REMOTE_T3_SERVER_ENTRY_PATH: "/zxcz/server.mjs",
        ZXCZ_COMMIT_HASH: "abc1234",
        ZXCZ_DESKTOP_LAN_HOST: "192.168.1.20",
        ZXCZ_DESKTOP_HTTPS_ENDPOINTS: "https://a.example, https://b.example",
        ZXCZ_OTLP_TRACES_URL: "https://otlp.example/traces",
        ZXCZ_OTLP_METRICS_URL: "https://otlp.example/metrics",
        ZXCZ_OTLP_LOGS_URL: "https://otlp.example/logs",
        ZXCZ_OTLP_EXPORT_INTERVAL_MS: "5000",
        ZXCZ_OTLP_HEADERS: "x-key=zxcz",
        ZXCZ_OTLP_PROTOCOL: "http/protobuf",
        ZXCZ_DESKTOP_LAUNCHER_PATH: "/zxcz/launcher",
        ZXCZ_DISABLE_AUTO_UPDATE: "true",
        ZXCZ_DESKTOP_MOCK_UPDATES: "true",
        ZXCZ_DESKTOP_MOCK_UPDATE_SERVER_PORT: "4141",
      });

      assert.deepStrictEqual(config.t3Home, Option.some("/zxcz/home"));
      assert.deepStrictEqual(config.configuredBackendPort, Option.some(4111));
      assert.deepStrictEqual(config.appUserModelIdOverride, Option.some("zxcz.app.id"));
      assert.deepStrictEqual(config.devRemoteT3ServerEntryPath, Option.some("/zxcz/server.mjs"));
      assert.deepStrictEqual(config.commitHashOverride, Option.some("abc1234"));
      assert.deepStrictEqual(config.desktopLanHostOverride, Option.some("192.168.1.20"));
      assert.deepStrictEqual(config.desktopHttpsEndpointUrls, [
        "https://a.example",
        "https://b.example",
      ]);
      assert.deepStrictEqual(config.otlpTracesUrl, Option.some("https://otlp.example/traces"));
      assert.deepStrictEqual(config.otlpMetricsUrl, Option.some("https://otlp.example/metrics"));
      assert.deepStrictEqual(config.otlpLogsUrl, Option.some("https://otlp.example/logs"));
      assert.equal(config.otlpExportIntervalMs, 5000);
      assert.deepStrictEqual(config.otlpHeaders, Option.some({ "x-key": "zxcz" }));
      assert.equal(config.otlpProtocol, "http/protobuf");
      assert.deepStrictEqual(config.desktopLauncherPath, Option.some("/zxcz/launcher"));
      assert.isTrue(config.disableAutoUpdate);
      assert.isTrue(config.mockUpdates);
      assert.equal(config.mockUpdateServerPort, 4141);
    }),
  );

  it.effect("ignores legacy T3CODE_* variables even when ZXCZ_* is unset or blank", () =>
    Effect.gen(function* () {
      const overridden = yield* readConfig({
        ZXCZ_HOME: "/zxcz/home",
        T3CODE_HOME: "/legacy/home",
        ZXCZ_PORT: "5222",
        T3CODE_PORT: "4111",
        ZXCZ_DESKTOP_HTTPS_ENDPOINTS: "https://zxcz.example",
        T3CODE_DESKTOP_HTTPS_ENDPOINTS: "https://legacy.example",
        ZXCZ_OTLP_EXPORT_INTERVAL_MS: "2500",
        T3CODE_OTLP_EXPORT_INTERVAL_MS: "5000",
        ZXCZ_OTLP_PROTOCOL: "http/json",
        T3CODE_OTLP_PROTOCOL: "http/protobuf",
        ZXCZ_DISABLE_AUTO_UPDATE: "false",
        T3CODE_DISABLE_AUTO_UPDATE: "true",
        ZXCZ_DESKTOP_MOCK_UPDATE_SERVER_PORT: "5151",
        T3CODE_DESKTOP_MOCK_UPDATE_SERVER_PORT: "4141",
      });

      assert.deepStrictEqual(overridden.t3Home, Option.some("/zxcz/home"));
      assert.deepStrictEqual(overridden.configuredBackendPort, Option.some(5222));
      assert.deepStrictEqual(overridden.desktopHttpsEndpointUrls, ["https://zxcz.example"]);
      assert.equal(overridden.otlpExportIntervalMs, 2500);
      assert.equal(overridden.otlpProtocol, "http/json");
      assert.isFalse(overridden.disableAutoUpdate);
      assert.equal(overridden.mockUpdateServerPort, 5151);

      const blank = yield* readConfig({
        ZXCZ_HOME: "   ",
        T3CODE_HOME: "/legacy/home",
        ZXCZ_PORT: "\t ",
        T3CODE_PORT: "4111",
        ZXCZ_DESKTOP_HTTPS_ENDPOINTS: " ",
        T3CODE_DESKTOP_HTTPS_ENDPOINTS: "https://legacy.example",
        ZXCZ_OTLP_EXPORT_INTERVAL_MS: " ",
        T3CODE_OTLP_EXPORT_INTERVAL_MS: "5000",
        ZXCZ_OTLP_PROTOCOL: " ",
        T3CODE_OTLP_PROTOCOL: "http/protobuf",
        ZXCZ_DISABLE_AUTO_UPDATE: "   ",
        T3CODE_DISABLE_AUTO_UPDATE: "true",
        ZXCZ_DESKTOP_MOCK_UPDATE_SERVER_PORT: "",
        T3CODE_DESKTOP_MOCK_UPDATE_SERVER_PORT: "4141",
      });

      assert.deepStrictEqual(blank.t3Home, Option.none());
      assert.deepStrictEqual(blank.configuredBackendPort, Option.none());
      assert.deepStrictEqual(blank.desktopHttpsEndpointUrls, []);
      assert.isFalse(blank.disableAutoUpdate);
    }),
  );
});
