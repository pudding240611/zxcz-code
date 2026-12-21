import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as DesktopConfig from "./DesktopConfig.ts";

const readConfig = (env: Readonly<Record<string, string | undefined>>) =>
  DesktopConfig.DesktopConfig.pipe(Effect.provide(DesktopConfig.layerTest(env)));

describe("DesktopConfig", () => {
  it.effect("reads legacy T3CODE_* variables when ZXCZ_* variables are unset", () =>
    Effect.gen(function* () {
      const config = yield* readConfig({
        T3CODE_HOME: " /legacy/home ",
        T3CODE_PORT: "4111",
        T3CODE_DESKTOP_APP_USER_MODEL_ID: "legacy.app.id",
        T3CODE_DEV_REMOTE_T3_SERVER_ENTRY_PATH: "/legacy/server.mjs",
        T3CODE_COMMIT_HASH: "abc1234",
        T3CODE_DESKTOP_LAN_HOST: "192.168.1.20",
        T3CODE_DESKTOP_HTTPS_ENDPOINTS: "https://a.example, https://b.example",
        T3CODE_OTLP_TRACES_URL: "https://otlp.example/traces",
        T3CODE_OTLP_METRICS_URL: "https://otlp.example/metrics",
        T3CODE_OTLP_LOGS_URL: "https://otlp.example/logs",
        T3CODE_OTLP_EXPORT_INTERVAL_MS: "5000",
        T3CODE_OTLP_HEADERS: "x-key=legacy",
        T3CODE_OTLP_PROTOCOL: "http/protobuf",
        T3CODE_DESKTOP_LAUNCHER_PATH: "/legacy/launcher",
        T3CODE_DISABLE_AUTO_UPDATE: "true",
        T3CODE_DESKTOP_MOCK_UPDATES: "true",
        T3CODE_DESKTOP_MOCK_UPDATE_SERVER_PORT: "4141",
      });

      assert.deepStrictEqual(config.t3Home, Option.some("/legacy/home"));
      assert.deepStrictEqual(config.configuredBackendPort, Option.some(4111));
      assert.deepStrictEqual(config.appUserModelIdOverride, Option.some("legacy.app.id"));
      assert.deepStrictEqual(config.devRemoteT3ServerEntryPath, Option.some("/legacy/server.mjs"));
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
      assert.deepStrictEqual(config.otlpHeaders, Option.some({ "x-key": "legacy" }));
      assert.equal(config.otlpProtocol, "http/protobuf");
      assert.deepStrictEqual(config.desktopLauncherPath, Option.some("/legacy/launcher"));
      assert.isTrue(config.disableAutoUpdate);
      assert.isTrue(config.mockUpdates);
      assert.equal(config.mockUpdateServerPort, 4141);
    }),
  );

  it.effect("prefers ZXCZ_* over T3CODE_* and falls back when ZXCZ_* is blank", () =>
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

      const fallback = yield* readConfig({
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

      assert.deepStrictEqual(fallback.t3Home, Option.some("/legacy/home"));
      assert.deepStrictEqual(fallback.configuredBackendPort, Option.some(4111));
      assert.deepStrictEqual(fallback.desktopHttpsEndpointUrls, ["https://legacy.example"]);
      assert.equal(fallback.otlpExportIntervalMs, 5000);
      assert.equal(fallback.otlpProtocol, "http/protobuf");
      assert.isTrue(fallback.disableAutoUpdate);
      assert.equal(fallback.mockUpdateServerPort, 4141);
    }),
  );
});
