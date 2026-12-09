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
const sensitiveExactNames = new Set(["DATABASE_URL", "PGPASSWORD", "MYSQL_PWD", "REDISCLI_AUTH"]);
const cloudCredentialPrefix = /^(?:AWS_|CF_|CLOUDFLARE_|AZURE_|GITHUB_|GH_)/;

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
  // Commands the agent runs inherit this env; the AppImage mount's libraries would shadow the system's.
  return Object.fromEntries(
    Object.entries(stripAppImageRuntimeEnv(baseEnv)).filter(([name]) => {
      const key = name.toUpperCase();
      if (key === "SSH_AUTH_SOCK" || key.startsWith("CF_ACCESS_")) return false;
      if (driver === "claudeAgent" && claudeStrippedHostNames.has(key)) return false;
      if (ownPrefixes.some((prefix) => key.startsWith(prefix))) return true;
      if (bedrock && key.startsWith("AWS_")) return true;
      if (vertex && /^(?:GOOGLE_|GCLOUD_|CLOUDSDK_)/.test(key)) return true;
      if (["CODEX_HOME", "GROK_HOME", "CLAUDE_CONFIG_DIR"].includes(key)) return true;
      return (
        !providerPrefixes.some((prefix) => key.startsWith(prefix)) &&
        !cloudCredentialPrefix.test(key) &&
        !credentialName.test(key) &&
        !sensitiveExactNames.has(key)
      );
    }),
  );
}

export const mergeProviderInstanceEnvironment = Effect.fn(function* (
  driver: string,
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
) {
  return yield* applyProviderInstanceEnvironment(
    environment,
    scrubProviderHostEnvironment(driver, baseEnv),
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
    // An unresolved secret reference carries no value; the registry resolves it for the provider.
    if (typeof variable.value !== "string") continue;
    // Windows reads names without regard to case, and a child gets the first spelling in sort
    // order. Normalize the configured name and remove inherited aliases.
    const name = windows ? variable.name.toUpperCase() : variable.name;
    if (windows) {
      for (const inherited of Object.keys(next)) {
        if (inherited.toUpperCase() === name) delete next[inherited];
      }
    }
    next[name] = expandHomeVariable(name, variable.value, home);
  }
  return next;
});
