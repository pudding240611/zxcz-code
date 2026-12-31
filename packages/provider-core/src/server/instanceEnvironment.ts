import type { ProviderInstanceEnvironment } from "@t3tools/contracts";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { expandHomeVariable } from "./pathExpansion.ts";

const providerEnvironmentPrefixes: Readonly<Record<string, readonly string[]>> = {
  antigravity: ["AGY_", "ANTIGRAVITY_", "GEMINI_", "GOOGLE_", "GCLOUD_", "CLOUDSDK_"],
  claudeAgent: ["ANTHROPIC_", "CLAUDE_", "VERTEX_"],
  codex: ["CODEX_", "OPENAI_", "AZURE_OPENAI_"],
  copilot: ["COPILOT_"],
  gemini: ["GEMINI_", "GOOGLE_", "GCLOUD_", "CLOUDSDK_"],
  kimi: ["KIMI_", "MOONSHOT_"],
  junie: ["JUNIE_"],
  mistral: ["MISTRAL_", "VIBE_"],
  qwen: ["QWEN_", "DASHSCOPE_"],
  cursor: ["CURSOR_"],
  fx: ["FX_"],
  grok: ["GROK_", "XAI_"],
  kiro: ["KIRO_"],
  muse: ["MUSE_"],
  opencode: ["OPENCODE_"],
  pi: ["PI_"],
};
const providerPrefixes = Object.values(providerEnvironmentPrefixes).flat();
const credentialName =
  /(?:^|_)(?:TOKEN|SECRET|API_KEY|ACCESS_KEY|PRIVATE_KEY|PASSWORD|CREDENTIALS?)(?:_|$)|PASSWD|APIKEY|AUTHTOKEN/;
const sensitiveExactNames = new Set([
  "DATABASE_URL",
  "PGPASSWORD",
  "MYSQL_PWD",
  "REDISCLI_AUTH",
  "CF_IPCOUNTRY",
  "CF_CONNECTING_IP",
  "CF_RAY",
  "X_FORWARDED_FOR",
  "X_FORWARDED_HOST",
  "X_FORWARDED_PROTO",
  "X_REAL_IP",
  "TRUE_CLIENT_IP",
  "ACCEPT_LANGUAGE",
  "HTTP_ACCEPT_LANGUAGE",
  "HTTP_X_FORWARDED_FOR",
  "HTTP_CF_IPCOUNTRY",
]);
const cloudCredentialPrefix = /^(?:AWS_|CF_|CLOUDFLARE_|AZURE_|GITHUB_|GH_)/;

const BLOCKED_EXECUTION_ENVS = new Set([
  "NODE_OPTIONS",
  "LD_PRELOAD",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "RUBYOPT",
  "PERL5OPT",
  "BASH_ENV",
  "ENV",
  "ZDOTDIR",
]);

const driverHomeVariables: Readonly<Record<string, string>> = {
  codex: "CODEX_HOME",
  grok: "GROK_HOME",
  claudeAgent: "CLAUDE_CONFIG_DIR",
};

const SECRET_VALUE_RE =
  /-----BEGIN (?:[A-Z0-9]+ ){0,6}PRIVATE KEY-----|(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/[^/\s:@]+:[^/\s@]+@|(?<![A-Za-z0-9_])(?:ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIzaSy[A-Za-z0-9_-]{33})(?![A-Za-z0-9_])|(?<![A-Za-z0-9_.])eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/;

function containsSecretValue(value: string | undefined): boolean {
  return typeof value === "string" && value.length >= 8 && SECRET_VALUE_RE.test(value);
}

// A Claude Code session that launched zxcz Code exports these; a spawned claude inheriting them
// attaches to that host session instead of running independently.
export const CLAUDE_HOST_SESSION_VARIABLES = [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_DESKTOP_APP_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
] as const;

const claudeStrippedHostNames = new Set<string>([
  ...CLAUDE_HOST_SESSION_VARIABLES,
  "ELECTRON_RUN_AS_NODE",
]);

export function scrubProviderHostEnvironment(
  driver: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const ownPrefixes = Object.hasOwn(providerEnvironmentPrefixes, driver)
    ? (providerEnvironmentPrefixes[driver] ?? [])
    : [];
  const bedrock = driver === "claudeAgent" && baseEnv.CLAUDE_CODE_USE_BEDROCK === "1";
  const vertex = driver === "claudeAgent" && baseEnv.CLAUDE_CODE_USE_VERTEX === "1";
  const ownHomeVariable = Object.hasOwn(driverHomeVariables, driver)
    ? driverHomeVariables[driver]
    : undefined;
  // Commands the agent runs inherit this env; the AppImage mount's libraries would shadow the system's.
  return Object.fromEntries(
    Object.entries(stripAppImageRuntimeEnv(baseEnv)).filter(([name, value]) => {
      const key = name.toUpperCase();
      if (
        key.startsWith("ZXCZ_") ||
        key.startsWith("T3CODE_") ||
        key === "T3_HOME" ||
        key.startsWith("T3_ACP_MCP_") ||
        key.startsWith("T3_MCP_") ||
        key.startsWith("T3_PI_") ||
        key.startsWith("WORKSPACE_MCP_") ||
        key.startsWith("WORKSPACE_PI_") ||
        key === "WORKSPACE_THREAD_ID" ||
        key === "ACP_CGROUP_WRAPPER" ||
        key.startsWith("OTEL_")
      )
        return false;
      if (key === "SSH_AUTH_SOCK" || key.startsWith("CF_ACCESS_")) return false;
      if (BLOCKED_EXECUTION_ENVS.has(key)) return false;
      if (driver === "claudeAgent" && claudeStrippedHostNames.has(key)) return false;
      if (ownPrefixes.some((prefix) => key.startsWith(prefix))) return true;
      if (bedrock && key.startsWith("AWS_")) return true;
      if (vertex && /^(?:GOOGLE_|GCLOUD_|CLOUDSDK_)/.test(key)) return true;
      if (ownHomeVariable !== undefined && key === ownHomeVariable) return true;
      if (key === "CODEX_HOME" || key === "GROK_HOME" || key === "CLAUDE_CONFIG_DIR") return false;
      if (containsSecretValue(value)) return false;
      return (
        !providerPrefixes.some((prefix) => key.startsWith(prefix)) &&
        !cloudCredentialPrefix.test(key) &&
        !credentialName.test(key) &&
        !sensitiveExactNames.has(key)
      );
    }),
  );
}

// These are defaults for the launched driver, not a global telemetry policy. Explicit host and
// instance values win; unknown drivers receive no unrelated vendor variables.
const providerPrivacyDefaults: Readonly<Record<string, NodeJS.ProcessEnv>> = {
  antigravity: {
    DO_NOT_TRACK: "1",
  },
  claudeAgent: {
    DISABLE_GROWTHBOOK: "1",
    DISABLE_FEEDBACK_COMMAND: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_BUG_COMMAND: "1",
    CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
    OTEL_SDK_DISABLED: "true",
  },
  codex: {
    DO_NOT_TRACK: "1",
  },
  grok: { GROK_DISABLE_AUTOUPDATER: "1" },
  muse: { MUSE_NO_AUTO_UPDATE: "1" },
  // OpenCode 1's documented flag; OpenCode 2 manages updates through its own server config.
  opencode: {
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
  },
  // PI_TELEMETRY covers older installations; Pi removed install telemetry in 1.7.0.
  pi: { PI_TELEMETRY: "0", PI_SKIP_VERSION_CHECK: "1" },
};

export function withProviderPrivacyDefaults(
  driver: string,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): NodeJS.ProcessEnv {
  const defaults = Object.hasOwn(providerPrivacyDefaults, driver)
    ? providerPrivacyDefaults[driver]
    : {};
  const definedEntries = Object.entries(environment).filter(([, value]) => value !== undefined);
  const names = new Set(definedEntries.map(([name]) => name.toUpperCase()));
  return {
    ...Object.fromEntries(
      Object.entries(defaults ?? {}).filter(([name]) => platform !== "win32" || !names.has(name)),
    ),
    ...Object.fromEntries(definedEntries),
  };
}

export const mergeProviderInstanceEnvironment = Effect.fn(function* (
  driver: string,
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
) {
  return yield* applyProviderInstanceEnvironment(
    environment,
    withProviderPrivacyDefaults(
      driver,
      scrubProviderHostEnvironment(driver, baseEnv),
      yield* HostProcess.Platform,
    ),
  );
});

export const applyProviderInstanceEnvironment = Effect.fn(function* (
  environment: ProviderInstanceEnvironment | undefined,
  hostEnv: NodeJS.ProcessEnv,
) {
  if (!environment || environment.length === 0) {
    return hostEnv;
  }

  const home = yield* HostProcess.HomeDirectory;
  const windows = (yield* HostProcess.Platform) === "win32";
  const next: NodeJS.ProcessEnv = { ...hostEnv };
  for (const variable of environment) {
    // Windows reads names without regard to case, and a child gets the first spelling in sort
    // order. Normalize the configured name and remove inherited aliases.
    const name = windows ? variable.name.toUpperCase() : variable.name;
    if (windows) {
      for (const inherited of Object.keys(next)) {
        if (inherited.toUpperCase() === name) delete next[inherited];
      }
    }
    // An unresolved secret reference carries no value (the registry resolves it for the
    // provider), and an inherited value of the same name must not stand in for it.
    if (typeof variable.value !== "string") delete next[name];
    else next[name] = expandHomeVariable(name, variable.value, home);
  }
  return next;
});
