import { OtlpHeadersFromString, OtlpProtocol } from "@t3tools/shared/observability";
import { optionalZxczConfig, zxczConfigWithDefault } from "@t3tools/shared/zxczEnv";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Option from "effect/Option";

const trimNonEmptyOption = (value: string): Option.Option<string> => {
  const trimmed = value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
};

export const trimmedString = (name: string) =>
  Config.String(name).pipe(Config.option, Config.map(Option.flatMap(trimNonEmptyOption)));

export const trimmedZxczString = (suffix: string) =>
  optionalZxczConfig(suffix, Config.String).pipe(Config.map(Option.flatMap(trimNonEmptyOption)));

const optionalZxczBoolean = (suffix: string) =>
  zxczConfigWithDefault(suffix, Config.Boolean, false);

const commaSeparatedZxczStrings = (suffix: string) =>
  trimmedZxczString(suffix).pipe(
    Config.map(
      Option.match({
        onNone: () => [],
        onSome: (value) =>
          value
            .split(",")
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0),
      }),
    ),
  );

const compactEnv = (env: Readonly<Record<string, string | undefined>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );

export const DesktopConfig = Config.all({
  appDataDirectory: trimmedString("APPDATA"),
  xdgConfigHome: trimmedString("XDG_CONFIG_HOME"),
  xdgDataHome: trimmedString("XDG_DATA_HOME"),
  t3Home: trimmedZxczString("HOME"),
  devServerUrl: Config.URL("VITE_DEV_SERVER_URL").pipe(Config.option),
  appUserModelIdOverride: trimmedZxczString("DESKTOP_APP_USER_MODEL_ID"),
  devRemoteT3ServerEntryPath: trimmedZxczString("DEV_REMOTE_T3_SERVER_ENTRY_PATH"),
  configuredBackendPort: optionalZxczConfig("PORT", Config.Port),
  commitHashOverride: trimmedZxczString("COMMIT_HASH"),
  desktopLanHostOverride: trimmedZxczString("DESKTOP_LAN_HOST"),
  desktopHttpsEndpointUrls: commaSeparatedZxczStrings("DESKTOP_HTTPS_ENDPOINTS"),
  otlpTracesUrl: trimmedZxczString("OTLP_TRACES_URL"),
  otlpMetricsUrl: trimmedZxczString("OTLP_METRICS_URL"),
  otlpLogsUrl: trimmedZxczString("OTLP_LOGS_URL"),
  otlpExportIntervalMs: zxczConfigWithDefault("OTLP_EXPORT_INTERVAL_MS", Config.Int, 10_000),
  otlpHeaders: optionalZxczConfig("OTLP_HEADERS", (name) =>
    Config.schema(OtlpHeadersFromString, name),
  ),
  otlpProtocol: zxczConfigWithDefault(
    "OTLP_PROTOCOL",
    (name) => Config.schema(OtlpProtocol, name),
    "http/json",
  ),
  desktopLauncherPath: trimmedZxczString("DESKTOP_LAUNCHER_PATH"),
  appImagePath: trimmedString("APPIMAGE"),
  disableAutoUpdate: optionalZxczBoolean("DISABLE_AUTO_UPDATE"),
  mockUpdates: optionalZxczBoolean("DESKTOP_MOCK_UPDATES"),
  mockUpdateServerPort: zxczConfigWithDefault("DESKTOP_MOCK_UPDATE_SERVER_PORT", Config.Port, 3000),
});

export const layerTest = (env: Readonly<Record<string, string | undefined>>) =>
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: compactEnv(env) }));
