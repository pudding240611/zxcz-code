import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { SecretProviderId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  mergeProviderInstanceEnvironment,
  scrubProviderHostEnvironment,
  withProviderPrivacyDefaults,
} from "./instanceEnvironment.ts";

describe("mergeProviderInstanceEnvironment", () => {
  it.effect.each([
    { value: "~/.account", tail: ".account" },
    { value: "~\\.account\\work", tail: ".account\\work" },
  ])("expands configured provider homes set to $value", ({ value, tail }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const baseEnv = {
        CODEX_HOME: "~/.inherited-codex",
        CLAUDE_CONFIG_DIR: "~/.inherited-claude",
        GROK_HOME: "~/.inherited-grok",
      };
      const environment = yield* mergeProviderInstanceEnvironment(
        "codex",
        [
          { name: "CODEX_HOME", value, sensitive: false },
          { name: "CLAUDE_CONFIG_DIR", value, sensitive: false },
          { name: "GROK_HOME", value, sensitive: false },
          { name: "CUSTOM_VALUE", value, sensitive: false },
        ],
        baseEnv,
      );

      expect(environment).toEqual({
        DO_NOT_TRACK: "1",
        CODEX_HOME: path.join("/home/ada", tail),
        CLAUDE_CONFIG_DIR: path.join("/home/ada", tail),
        GROK_HOME: path.join("/home/ada", tail),
        CUSTOM_VALUE: value,
      });
      expect(baseEnv).toEqual({
        CODEX_HOME: "~/.inherited-codex",
        CLAUDE_CONFIG_DIR: "~/.inherited-claude",
        GROK_HOME: "~/.inherited-grok",
      });
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.effect("leaves inherited provider homes unchanged", () =>
    Effect.gen(function* () {
      const baseEnv = { CODEX_HOME: "~/.codex", CLAUDE_CONFIG_DIR: "~\\.claude" };

      expect(
        yield* mergeProviderInstanceEnvironment(
          "codex",
          [{ name: "CUSTOM_VALUE", value: "~/.custom", sensitive: false }],
          baseEnv,
        ),
      ).toEqual({ DO_NOT_TRACK: "1", CODEX_HOME: "~/.codex", CUSTOM_VALUE: "~/.custom" });
    }),
  );

  it("strips cross-driver home vars, blocked execution envs, and secret-bearing values", () => {
    expect(
      scrubProviderHostEnvironment("codex", {
        PATH: "/bin",
        CODEX_HOME: "/home/dev/.codex",
        CLAUDE_CONFIG_DIR: "/home/dev/.claude",
        GROK_HOME: "/home/dev/.grok",
        NODE_OPTIONS: "--require /tmp/evil.js",
        LD_PRELOAD: "/tmp/evil.so",
        DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
        PYTHONPATH: "/tmp/py",
        CUSTOM_PEM: "-----BEGIN RSA PRIVATE KEY-----\nMIIEow...",
        CUSTOM_URL: "postgres://admin:supersecret@db.internal/app",
        CUSTOM_GH: "ghp_abcdefghijklmnopqrstuvwxyz123456",
        CUSTOM_AWS: ["AKIA", "SYNTHETIC0000000"].join(""),
        CUSTOM_GOOGLE: "AIzaSy" + "a".repeat(33),
        CUSTOM_JWT: ["eyJFixture", "CanaryPayload", "SyntheticSignature"].join("."),
        CUSTOM_SCHEME: "fixture+db://sample:fixture@example.test/socket",
        SAFE_VAR: "hello-world",
      }),
    ).toEqual({
      PATH: "/bin",
      CODEX_HOME: "/home/dev/.codex",
      SAFE_VAR: "hello-world",
    });
  });

  it("includes marketplace autoinstall and otel opt-outs in claudeAgent privacy defaults", () => {
    const defaults = withProviderPrivacyDefaults("claudeAgent", {});
    expect(defaults.CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL).toBe("1");
    expect(defaults.OTEL_SDK_DISABLED).toBe("true");
  });

  it.effect(
    "overrides inherited environment values, preserves empty strings, and drops inherited values for unresolved secrets",
    () =>
      Effect.gen(function* () {
        expect(
          yield* mergeProviderInstanceEnvironment(
            "codex",
            [
              { name: "OPENROUTER_API_KEY", value: "sk-or-test", sensitive: true },
              { name: "ANTHROPIC_API_KEY", value: "", sensitive: false },
              {
                name: "OPENAI_API_KEY",
                value: {
                  provider: SecretProviderId.make("personal"),
                  reference: "op://Private/OpenAI/credential",
                },
                sensitive: true,
              },
            ],
            { ANTHROPIC_API_KEY: "inherited", OPENAI_API_KEY: "inherited", PATH: "/bin" },
          ),
        ).toEqual({
          DO_NOT_TRACK: "1",
          OPENROUTER_API_KEY: "sk-or-test",
          ANTHROPIC_API_KEY: "",
          PATH: "/bin",
        });
      }),
  );

  it.effect.each([
    { driver: "codex", ownVariable: "OPENAI_API_KEY" },
    { driver: "claudeAgent", ownVariable: "ANTHROPIC_AUTH_TOKEN" },
    { driver: "antigravity", ownVariable: "GEMINI_API_KEY" },
    { driver: "copilot", ownVariable: "COPILOT_GITHUB_TOKEN" },
    { driver: "cursor", ownVariable: "CURSOR_API_KEY" },
    { driver: "opencode", ownVariable: "OPENCODE_API_KEY" },
    { driver: "grok", ownVariable: "XAI_API_KEY" },
    { driver: "pi", ownVariable: "PI_CODING_AGENT_DIR" },
    { driver: "kiro", ownVariable: "KIRO_API_KEY" },
    { driver: "muse", ownVariable: "MUSE_API_KEY" },
    { driver: "fx", ownVariable: "FX_API_KEY" },
  ])(
    "only inherits $driver credentials and accepts explicit overrides",
    ({ driver, ownVariable }) =>
      Effect.gen(function* () {
        const base = {
          PATH: "/bin",
          PWD: "/workspace",
          OLDPWD: "/previous",
          HOME: "/home/dev",
          TMPDIR: "/tmp",
          API_ENDPOINT: "https://api.example.com",
          T3CODE_TELEMETRY_KEY: "server-only",
          T3CODE_OTLP_HEADERS: "server-only",
          t3code_other_setting: "server-only",
          OTEL_EXPORTER_OTLP_HEADERS: "server-only",
          otel_resource_attributes: "server-only",
          [ownVariable]: "provider-value",
          SSH_AUTH_SOCK: "/host/socket",
          GH_TOKEN: "host-token",
          github_token: "host-token",
          CF_ACCESS_CLIENT_ID: "cloudflare-client",
          CF_ACCESS_CLIENT_SECRET: "cloudflare-secret",
          AWS_ACCESS_KEY_ID: "aws-client",
          AWS_SECRET_ACCESS_KEY: "aws-secret",
          OTHER_SERVICE_TOKEN: "generic-token",
          OTHER_SECRET: "generic-secret",
          OTHER_API_KEY: "generic-key",
          NAS_CPA_API_KEY: "gateway-key",
          DATABASE_URL: "postgres://user:pass@localhost/db",
          PGPASSWORD: "pg-secret-password",
          MYSQL_PWD: "mysql-secret-password",
          REDISCLI_AUTH: "redis-secret-auth",
          SAMBA_PASSWD: "samba-secret-password",
          LDAP_BINDPASSWD: "ldap-secret-password",
          ACME_APIKEY: "acme-secret-key",
          VENDORAPIKEY: "vendor-secret-key",
          AUTHTOKEN: "bare-auth-token",
          SERVICE_AUTHTOKEN: "service-auth-token",
          MYAUTHTOKEN: "concat-auth-token",
          ...(driver === "codex" ? { ANTHROPIC_API_KEY: "other" } : { OPENAI_API_KEY: "other" }),
        };
        expect(yield* mergeProviderInstanceEnvironment(driver, undefined, base)).toEqual(
          withProviderPrivacyDefaults(driver, {
            PATH: "/bin",
            PWD: "/workspace",
            OLDPWD: "/previous",
            HOME: "/home/dev",
            TMPDIR: "/tmp",
            API_ENDPOINT: "https://api.example.com",
            [ownVariable]: "provider-value",
          }),
        );
        expect(
          yield* mergeProviderInstanceEnvironment(
            driver,
            [
              { name: ownVariable, value: "override", sensitive: true },
              { name: "SSH_AUTH_SOCK", value: "/opted-in/socket", sensitive: false },
              { name: "GH_TOKEN", value: "opted-in", sensitive: true },
              { name: "T3CODE_TELEMETRY_KEY", value: "instance-only", sensitive: true },
              { name: "OTEL_EXPORTER_OTLP_HEADERS", value: "instance-only", sensitive: true },
            ],
            base,
          ),
        ).toEqual(
          withProviderPrivacyDefaults(driver, {
            PATH: "/bin",
            PWD: "/workspace",
            OLDPWD: "/previous",
            HOME: "/home/dev",
            TMPDIR: "/tmp",
            API_ENDPOINT: "https://api.example.com",
            [ownVariable]: "override",
            SSH_AUTH_SOCK: "/opted-in/socket",
            GH_TOKEN: "opted-in",
            T3CODE_TELEMETRY_KEY: "instance-only",
            OTEL_EXPORTER_OTLP_HEADERS: "instance-only",
          }),
        );
      }),
  );

  const appDir = "/tmp/.mount_T3-CodXXXX";
  const systemLibraryPath = "/home/ada/lib:/home/ada/.local/lib";
  it.effect.each([
    {
      label: "without configured variables",
      environment: undefined,
      libraryPath: `${appDir}/usr/lib;${systemLibraryPath}`,
      keptLibraryPath: systemLibraryPath,
    },
    {
      label: "alongside configured variables",
      environment: [{ name: "CUSTOM_VALUE", value: "set", sensitive: false }],
      libraryPath: `${appDir}/usr/lib;${systemLibraryPath}`,
      keptLibraryPath: systemLibraryPath,
    },
    {
      label: "keeping a lone current-directory entry",
      environment: undefined,
      libraryPath: `${appDir}/usr/lib:`,
      keptLibraryPath: ":",
    },
  ])(
    "drops the AppImage runtime from the inherited environment $label",
    ({ environment, libraryPath, keptLibraryPath }) =>
      Effect.gen(function* () {
        const merged = yield* mergeProviderInstanceEnvironment("codex", environment, {
          APPIMAGE: "/home/ada/T3-Code.AppImage",
          APPDIR: appDir,
          ARGV0: "/home/ada/T3-Code.AppImage",
          OWD: "/home/ada",
          PATH: `${appDir}:${appDir}/usr/sbin::/usr/bin`,
          LD_LIBRARY_PATH: libraryPath,
          XDG_DATA_DIRS: `${appDir}/usr/share/:/usr/share`,
          GSETTINGS_SCHEMA_DIR: `${appDir}/usr/share/glib-2.0/schemas`,
        });

        expect(merged).toEqual({
          DO_NOT_TRACK: "1",
          PATH: ":/usr/bin",
          LD_LIBRARY_PATH: keptLibraryPath,
          XDG_DATA_DIRS: "/usr/share",
          ...(environment ? { CUSTOM_VALUE: "set" } : {}),
        });
      }),
  );

  it.effect("replaces every inherited spelling of a name on Windows, and only there", () =>
    Effect.gen(function* () {
      const merge = (platform: NodeJS.Platform) =>
        mergeProviderInstanceEnvironment(
          "codex",
          [{ name: "Https_Proxy", value: "http://gateway", sensitive: false }],
          { HTTPS_PROXY: "http://mine", PATH: "/bin" },
        ).pipe(Effect.provideService(HostProcess.Platform, platform));
      // A home variable in another spelling is still expanded.
      expect(
        yield* mergeProviderInstanceEnvironment(
          "codex",
          [{ name: "Codex_Home", value: "~/corp", sensitive: false }],
          {},
        ).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
        ),
      ).toEqual({ DO_NOT_TRACK: "1", CODEX_HOME: "/home/ada/corp" });
      // Upper case sorts first, so it also wins where a spawn merges the parent environment back.
      expect(yield* merge("win32")).toEqual({
        DO_NOT_TRACK: "1",
        HTTPS_PROXY: "http://gateway",
        PATH: "/bin",
      });
      expect(yield* merge("linux")).toEqual({
        DO_NOT_TRACK: "1",
        HTTPS_PROXY: "http://mine",
        Https_Proxy: "http://gateway",
        PATH: "/bin",
      });
    }),
  );

  it("strips Claude host session variables and ELECTRON_RUN_AS_NODE when scrubbing claudeAgent host env", () => {
    expect(
      scrubProviderHostEnvironment("claudeAgent", {
        PATH: "/bin",
        ANTHROPIC_API_KEY: "own-key",
        CLAUDE_CONFIG_DIR: "/home/dev/.claude",
        CLAUDECODE: "1",
        CLAUDE_CODE_SESSION_ID: "host-session",
        CLAUDE_CODE_MESSAGING_TOKEN: "host-msg-token",
        ELECTRON_RUN_AS_NODE: "1",
      }),
    ).toEqual({
      PATH: "/bin",
      ANTHROPIC_API_KEY: "own-key",
      CLAUDE_CONFIG_DIR: "/home/dev/.claude",
    });
  });

  it("scrubs T3 host, ACP MCP, Pi MCP, workspace MCP, and OTEL variables while keeping unrelated vars", () => {
    expect(
      scrubProviderHostEnvironment("codex", {
        PATH: "/bin",
        ZXCZ_HOME: "/state",
        ZXCZ_DISABLE_BUILTIN_MCP: "1",
        ZXCZ_TELEMETRY_ENABLED: "false",
        T3_HOME: "/state",
        T3CODE_HOME: "/state",
        T3CODE_PORT: "3773",
        T3_ACP_MCP_ENDPOINT: "http://127.0.0.1/mcp",
        T3_MCP_URL: "http://127.0.0.1/mcp",
        T3_PI_RUNTIME_MODE: "full-access",
        WORKSPACE_MCP_ENDPOINT: "http://127.0.0.1/mcp",
        WORKSPACE_MCP_AUTHORIZATION: "Bearer secret",
        WORKSPACE_PI_RUNTIME_MODE: "full-access",
        WORKSPACE_THREAD_ID: "thread-1",
        ACP_CGROUP_WRAPPER: "1",
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
        CF_IPCOUNTRY: "US",
        X_FORWARDED_FOR: "203.0.113.10",
        ACCEPT_LANGUAGE: "zh-CN,zh;q=0.9",
        HTTP_ACCEPT_LANGUAGE: "zh-CN",
        CUSTOM_USER_VAR: "keep-me",
      }),
    ).toEqual({
      PATH: "/bin",
      CUSTOM_USER_VAR: "keep-me",
    });
  });
});
