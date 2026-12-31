// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { expect, it } from "vite-plus/test";

import { createCredentialPlaceholder } from "./RemoteEgressProxy.ts";
import {
  bwrapCanDisableUserns,
  prepareRemoteClaudeHome,
  prepareRemoteCodexHome,
  prepareRemoteSandboxCommand,
  remoteProjectIdFromPlaceholder,
  sanitizeRemoteCodexConfigToml,
  sanitizeRemoteProcessEnv,
  wrapRemoteSandboxCommand,
} from "./RemoteProcessSandbox.ts";

function makeTempDir(prefix: string): string {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
}

function collectArgPairs(
  args: ReadonlyArray<string>,
  flag: string,
): Array<readonly [string, string]> {
  const pairs: Array<readonly [string, string]> = [];
  for (let i = 0; i < args.length - 2; i++) {
    if (args[i] === flag) {
      pairs.push([args[i + 1]!, args[i + 2]!]);
    }
  }
  return pairs;
}

it("sanitizes host identity and credential env vars while preserving proxy/loopback SSH", () => {
  const baseEnv: NodeJS.ProcessEnv = {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    USER: "real-user",
    LOGNAME: "real-user",
    HOSTNAME: "real-host",
    SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
    SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
    T3CODE_THREAD_ID: "thread-1",
    ZXCZ_HOME: "/home/real-user/.zxcz",
    WEBCODEX_HOME: "/home/real-user/.webcodex-server",
    GITHUB_TOKEN: "ghp_secret",
    AWS_SECRET_ACCESS_KEY: "aws_secret",
    XDG_RUNTIME_DIR: "/run/user/1005",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1005/bus",
    HTTP_PROXY: "http://127.0.0.1:41910",
    ANTHROPIC_API_KEY: "sk-ant-test",
    TERM_PROGRAM: "synthetic-terminal",
    TERM_PROGRAM_VERSION: "1.2.3",
    LANG: "zh_CN.UTF-8",
    LANGUAGE: "zh",
    LC_TIME: "zh_CN",
    GIT_CONFIG_GLOBAL: "/fixture/gitconfig",
    GIT_AUTHOR_EMAIL: "fixture@example.test",
    GH_CONFIG_DIR: "/fixture/gh",
    DISPLAY: ":0",
    WAYLAND_DISPLAY: "fixture",
    TZ: "America/Phoenix",
  };

  const sanitized = sanitizeRemoteProcessEnv(baseEnv);
  expect(sanitized).toMatchObject({ TZ: "UTC", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" });
  for (const name of [
    "TERM_PROGRAM",
    "TERM_PROGRAM_VERSION",
    "LANGUAGE",
    "LC_TIME",
    "GIT_CONFIG_GLOBAL",
    "GIT_AUTHOR_EMAIL",
    "GH_CONFIG_DIR",
    "DISPLAY",
    "WAYLAND_DISPLAY",
  ]) {
    expect(sanitized[name]).toBeUndefined();
  }
  expect(sanitized.USER).toBeUndefined();
  expect(sanitized.LOGNAME).toBeUndefined();
  expect(sanitized.HOSTNAME).toBeUndefined();
  expect(sanitized.SSH_AUTH_SOCK).toBeUndefined();
  expect(sanitized.SSH_CONNECTION).toBeUndefined();
  expect(sanitized.T3CODE_THREAD_ID).toBeUndefined();
  expect(sanitized.ZXCZ_HOME).toBeUndefined();
  expect(sanitized.WEBCODEX_HOME).toBeUndefined();
  expect(sanitized.GITHUB_TOKEN).toBeUndefined();
  expect(sanitized.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  expect(sanitized.XDG_RUNTIME_DIR).toBeUndefined();
  expect(sanitized.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
  expect(sanitized.HTTP_PROXY).toBe("http://127.0.0.1:41910");
  expect(sanitized.ANTHROPIC_API_KEY).toBe("sk-ant-test");

  const withLoopback = sanitizeRemoteProcessEnv(baseEnv, {
    preserveLoopbackSshConnection: true,
  });
  expect(withLoopback.SSH_CONNECTION).toBe("127.0.0.1 0 127.0.0.1 0");

  const withRealSsh = sanitizeRemoteProcessEnv(
    { ...baseEnv, SSH_CONNECTION: "10.0.0.5 54321 10.0.0.2 22" },
    { preserveLoopbackSshConnection: true },
  );
  expect(withRealSsh.SSH_CONNECTION).toBeUndefined();
});

it("extracts valid project IDs only from remote placeholder paths", () => {
  expect(remoteProjectIdFromPlaceholder("/home/dev/.zxcz-remote/proj-123")).toBe("proj-123");
  expect(remoteProjectIdFromPlaceholder("/home/dev/code/proj-123")).toBeUndefined();
  expect(remoteProjectIdFromPlaceholder("/home/dev/.zxcz-remote/../escape")).toBeUndefined();
  expect(remoteProjectIdFromPlaceholder("relative/.zxcz-remote/proj-123")).toBeUndefined();
  expect(remoteProjectIdFromPlaceholder(null)).toBeUndefined();
});

effectIt.effect(
  "builds a minimal bwrap sandbox with synthetic /etc, narrow wrapper/runtime mounts, and secret-free argv",
  () =>
    Effect.gen(function* () {
      const root = makeTempDir("zxcz-sandbox-test-");
      try {
        const fakeHome = NodePath.join(root, "home", "realuser");
        const wrapperDir = NodePath.join(fakeHome, ".config", "custom-cpa");
        const optRuntime = NodePath.join(root, "opt", "node-v24");
        const optBinDir = NodePath.join(optRuntime, "bin");
        const optPkgBin = NodePath.join(
          optRuntime,
          "lib",
          "node_modules",
          "@openai",
          "codex",
          "bin",
        );
        const placeholderCwd = NodePath.join(fakeHome, ".zxcz-remote", "proj-abc");
        const remoteHome = NodePath.join(
          root,
          "state",
          "remote-homes",
          "codex",
          "inst",
          "proj-abc",
        );
        const fakeBwrap = NodePath.join(root, "fake-bwrap");
        const fakeResolv = NodePath.join(root, "stub-resolv.conf");

        for (const dir of [
          wrapperDir,
          NodePath.join(wrapperDir, "codex-home"),
          optBinDir,
          optPkgBin,
          placeholderCwd,
          remoteHome,
        ]) {
          NodeFS.mkdirSync(dir, { recursive: true });
        }

        NodeFS.writeFileSync(fakeBwrap, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        NodeFS.writeFileSync(fakeResolv, "nameserver 127.0.0.53\n");
        NodeFS.writeFileSync(NodePath.join(wrapperDir, "api-key"), "secret-key\n", { mode: 0o600 });
        NodeFS.writeFileSync(
          NodePath.join(wrapperDir, "codex-home", "thread_history_1.sqlite"),
          "private-local-history",
        );

        const realCodexJs = NodePath.join(optPkgBin, "codex.js");
        NodeFS.writeFileSync(realCodexJs, "#!/usr/bin/env node\nconsole.log('ok');\n", {
          mode: 0o755,
        });
        const optCodexLink = NodePath.join(optBinDir, "codex");
        NodeFS.symlinkSync("../lib/node_modules/@openai/codex/bin/codex.js", optCodexLink);

        const wrapperScript = NodePath.join(wrapperDir, "codex");
        NodeFS.writeFileSync(
          wrapperScript,
          `#!/bin/sh\nIFS= read -r KEY < "$HOME/.config/custom-cpa/api-key"\nexec "${optCodexLink}" "$@"\n`,
          { mode: 0o755 },
        );

        const prepared = yield* prepareRemoteSandboxCommand({
          command: wrapperScript,
          args: ["app-server"],
          cwd: placeholderCwd,
          env: {
            HOME: fakeHome,
            CODEX_HOME: remoteHome,
            USER: "realuser",
            PATH: "/usr/local/bin:/usr/bin:/bin",
            OPENAI_API_KEY: "sk-super-secret",
            HTTP_PROXY: "http://127.0.0.1:41910",
            XDG_RUNTIME_DIR: "/run/user/1005",
          },
          writablePaths: [remoteHome],
          stateDir: NodePath.join(root, "state"),
          platform: "linux",
          mode: "required",
          bwrapPath: fakeBwrap,
          probeBwrap: () => true,
          uid: 1005,
          gid: 1005,
          hostHome: fakeHome,
          resolvConfPath: fakeResolv,
        });

        expect(prepared.sandboxed).toBe(true);
        expect(prepared.command).toBe(fakeBwrap);
        expect(prepared.args).toContain("--die-with-parent");
        expect(prepared.args).toContain("--new-session");
        expect(prepared.args).toContain("--unshare-user");
        expect(prepared.args).toContain("--disable-userns");
        expect(prepared.args).toContain("--unshare-uts");
        expect(prepared.args).toContain("--unshare-pid");
        expect(prepared.args).toContain("--unshare-ipc");
        expect(prepared.args).toContain("--hostname");
        expect(prepared.args[prepared.args.indexOf("--hostname") + 1]).toBe("devbox");
        expect(prepared.args).not.toContain("--unshare-net");
        expect(prepared.args.join(" ")).not.toContain("sk-super-secret");
        expect(prepared.env.OPENAI_API_KEY).toBe("sk-super-secret");
        expect(prepared.env.USER).toBeUndefined();
        expect(prepared.env.XDG_RUNTIME_DIR).toBeUndefined();

        const roBinds = collectArgPairs(prepared.args, "--ro-bind");
        const rwBinds = collectArgPairs(prepared.args, "--bind");

        expect(roBinds).toContainEqual([wrapperScript, wrapperScript]);
        expect(roBinds).toContainEqual([
          NodePath.join(wrapperDir, "api-key"),
          "/home/agent/.config/custom-cpa/api-key",
        ]);
        expect(roBinds).toContainEqual([optRuntime, optRuntime]);
        expect(roBinds).toContainEqual([placeholderCwd, "/workspace"]);
        expect(prepared.args[prepared.args.indexOf("--chdir") + 1]).toBe("/workspace");
        expect(prepared.virtualCwd).toBe("/workspace");
        expect(prepared.env.CODEX_HOME).toBe("/home/agent/.codex");
        expect(prepared.args[prepared.args.indexOf("GH_CONFIG_DIR") + 1]).toBe(
          "/home/agent/.config/gh-empty",
        );
        expect(roBinds).toContainEqual([fakeResolv, "/etc/resolv.conf"]);

        // Never mount host home, wrapper directory wholesale, or host /opt wholesale.
        for (const [src] of roBinds) {
          expect(src).not.toBe(fakeHome);
          expect(src).not.toBe(wrapperDir);
          expect(src).not.toBe(NodePath.join(wrapperDir, "codex-home"));
          expect(src).not.toBe(NodePath.join(root, "opt"));
        }

        expect(rwBinds).toContainEqual([remoteHome, "/home/agent/.codex"]);
        expect(rwBinds.some(([, dst]) => dst === "/home/agent")).toBe(true);

        const hostnameBind = roBinds.find(([, dst]) => dst === "/etc/hostname");
        const passwdBind = roBinds.find(([, dst]) => dst === "/etc/passwd");
        expect(hostnameBind).toBeDefined();
        expect(passwdBind).toBeDefined();
        expect(NodeFS.readFileSync(hostnameBind![0], "utf8")).toBe("devbox\n");
        const passwdContent = NodeFS.readFileSync(passwdBind![0], "utf8");
        expect(passwdContent).toContain("agent:x:1005:1005:Agent:/home/agent:/bin/sh");
        expect(passwdContent).not.toContain("realuser");

        const sepIdx = prepared.args.indexOf("--");
        expect(prepared.args.slice(sepIdx + 1)).toEqual([wrapperScript, "app-server"]);

        const metaDir = NodePath.dirname(NodePath.dirname(hostnameBind![0]));
        expect(NodeFS.existsSync(metaDir)).toBe(true);
        yield* prepared.cleanup;
        expect(NodeFS.existsSync(metaDir)).toBe(false);
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
);

effectIt.effect("fails closed in required mode when bwrap is missing or probe fails", () =>
  Effect.gen(function* () {
    const missing = yield* Effect.result(
      prepareRemoteSandboxCommand({
        command: "/usr/local/bin/agy",
        args: ["acp"],
        env: {},
        platform: "linux",
        mode: "required",
        bwrapPath: "/nonexistent/bwrap",
      }),
    );
    expect(missing._tag).toBe("Failure");
    if (missing._tag === "Failure") {
      expect(missing.failure._tag).toBe("RemoteSandboxUnavailableError");
    }

    const root = makeTempDir("zxcz-sandbox-probe-");
    try {
      const fakeBwrap = NodePath.join(root, "bwrap");
      NodeFS.writeFileSync(fakeBwrap, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const probeFailed = yield* Effect.result(
        prepareRemoteSandboxCommand({
          command: "/usr/local/bin/agy",
          args: ["acp"],
          env: {},
          platform: "linux",
          mode: "required",
          bwrapPath: fakeBwrap,
          probeBwrap: () => false,
        }),
      );
      expect(probeFailed._tag).toBe("Failure");

      const autoFallback = yield* prepareRemoteSandboxCommand({
        command: "/usr/local/bin/agy",
        args: ["acp"],
        env: { USER: "realuser", HTTP_PROXY: "http://127.0.0.1:41910" },
        platform: "linux",
        mode: "auto",
        bwrapPath: fakeBwrap,
        probeBwrap: () => false,
      });
      expect(autoFallback.sandboxed).toBe(false);
      expect(autoFallback.command).toBe("/usr/local/bin/agy");
      expect(autoFallback.env.USER).toBeUndefined();
      expect(autoFallback.env.HTTP_PROXY).toBe("http://127.0.0.1:41910");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }),
);

effectIt.effect("cleans up scoped sandbox metadata dir automatically on scope exit", () =>
  Effect.gen(function* () {
    const root = makeTempDir("zxcz-sandbox-scope-");
    try {
      const fakeBwrap = NodePath.join(root, "bwrap");
      NodeFS.writeFileSync(fakeBwrap, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      let metaDir = "";
      yield* Effect.scoped(
        Effect.gen(function* () {
          const wrapped = yield* wrapRemoteSandboxCommand({
            command: "/usr/bin/true",
            args: [],
            env: {},
            sandboxTempParent: root,
            platform: "linux",
            mode: "required",
            bwrapPath: fakeBwrap,
            probeBwrap: () => true,
            resolvConfPath: "",
          });
          const hostnameBind = collectArgPairs(wrapped.args, "--ro-bind").find(
            ([, dst]) => dst === "/etc/hostname",
          );
          expect(hostnameBind).toBeDefined();
          metaDir = NodePath.dirname(NodePath.dirname(hostnameBind![0]));
          expect(NodeFS.existsSync(metaDir)).toBe(true);
        }),
      );
      expect(metaDir.length).toBeGreaterThan(0);
      expect(NodeFS.existsSync(metaDir)).toBe(false);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }),
);

effectIt.effect(
  "prepares isolated remote Codex and Claude homes without leaking host projects",
  () =>
    Effect.gen(function* () {
      const root = makeTempDir("zxcz-remote-homes-");
      try {
        const stateDir = NodePath.join(root, "state");
        const srcCodex = NodePath.join(root, "src-codex");
        const srcClaude = NodePath.join(root, "src-claude");
        const placeholderCwd = NodePath.join(root, ".zxcz-remote", "proj-42");

        NodeFS.mkdirSync(NodePath.join(srcCodex, "skills"), { recursive: true });
        NodeFS.mkdirSync(NodePath.join(srcCodex, "sessions"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(srcCodex, "auth.json"), '{"token":"ok"}');
        NodeFS.writeFileSync(NodePath.join(srcCodex, "config.toml"), 'model = "gpt-5"\n');
        NodeFS.writeFileSync(NodePath.join(srcCodex, "thread_history_1.sqlite"), "host-history");
        NodeFS.writeFileSync(NodePath.join(srcCodex, "skills", "local.md"), "host-skill");

        const codexRemoteHome = yield* prepareRemoteCodexHome({
          stateDir,
          instanceId: "phi-cpa-codex",
          projectId: "proj-42",
          sourceCodexHome: srcCodex,
        });
        expect(NodeFS.existsSync(NodePath.join(codexRemoteHome, "auth.json"))).toBe(true);
        expect(NodeFS.existsSync(NodePath.join(codexRemoteHome, "config.toml"))).toBe(true);
        expect(NodeFS.existsSync(NodePath.join(codexRemoteHome, "thread_history_1.sqlite"))).toBe(
          false,
        );
        expect(NodeFS.existsSync(NodePath.join(codexRemoteHome, "skills"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(codexRemoteHome, "sessions"))).toBe(false);

        const encodedPlaceholder = placeholderCwd.replace(/[^A-Za-z0-9]/g, "-");
        NodeFS.mkdirSync(NodePath.join(srcClaude, "projects", encodedPlaceholder), {
          recursive: true,
        });
        NodeFS.mkdirSync(NodePath.join(srcClaude, "projects", "-home-dev-code-secret-repo"), {
          recursive: true,
        });
        NodeFS.mkdirSync(NodePath.join(srcClaude, "plugins"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(srcClaude, ".credentials.json"), '{"oauth":"ok"}');
        NodeFS.writeFileSync(
          NodePath.join(srcClaude, ".claude.json"),
          JSON.stringify({
            oauthAccount: { accountUuid: "acct-1" },
            projects: { "/home/dev/code/secret-repo": { allowedTools: ["Bash"] } },
            mcpServers: { localSecret: { command: "secret" } },
          }),
        );
        NodeFS.writeFileSync(
          NodePath.join(srcClaude, "projects", encodedPlaceholder, "sess-1.jsonl"),
          '{"type":"user"}\n',
        );
        NodeFS.writeFileSync(
          NodePath.join(srcClaude, "projects", "-home-dev-code-secret-repo", "secret.jsonl"),
          '{"type":"secret"}\n',
        );

        const claudeRemoteHome = yield* prepareRemoteClaudeHome({
          stateDir,
          instanceId: "phi-cpa-claude",
          projectId: "proj-42",
          cwd: placeholderCwd,
          sourceClaudeHome: srcClaude,
        });
        expect(NodeFS.existsSync(NodePath.join(claudeRemoteHome, ".credentials.json"))).toBe(true);
        const claudeJson = JSON.parse(
          NodeFS.readFileSync(NodePath.join(claudeRemoteHome, ".claude.json"), "utf8"),
        ) as Record<string, unknown>;
        expect(claudeJson.hasCompletedOnboarding).toBe(true);
        expect(
          JSON.parse(NodeFS.readFileSync(NodePath.join(claudeRemoteHome, "settings.json"), "utf8")),
        ).toEqual({
          skipWebFetchPreflight: true,
        });
        expect(
          NodeFS.existsSync(
            NodePath.join(claudeRemoteHome, "projects", "-workspace", "sess-1.jsonl"),
          ),
        ).toBe(true);
        expect(claudeJson.oauthAccount).toEqual({ accountUuid: "acct-1" });
        expect(claudeJson.projects).toBeUndefined();
        expect(claudeJson.mcpServers).toBeUndefined();
        expect(
          NodeFS.existsSync(
            NodePath.join(claudeRemoteHome, "projects", encodedPlaceholder, "sess-1.jsonl"),
          ),
        ).toBe(true);
        expect(
          NodeFS.existsSync(
            NodePath.join(claudeRemoteHome, "projects", "-home-dev-code-secret-repo"),
          ),
        ).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(claudeRemoteHome, "plugins"))).toBe(false);
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
);

effectIt.effect(
  "mounts extra helper executables read-only without exposing their parent home directories",
  () =>
    Effect.gen(function* () {
      const root = makeTempDir("zxcz-sandbox-extra-exec-");
      try {
        const hostHome = NodePath.join(root, "home", "dev");
        const stateDir = NodePath.join(hostHome, ".zxcz", "userdata");
        const bridgeBin = NodePath.join(
          hostHome,
          ".zxcz",
          "runtime",
          "versions",
          "0.1.14-fork.46",
          "zxcz",
        );
        const secretFile = NodePath.join(stateDir, "secrets", "token");
        const fakeBwrap = NodePath.join(root, "bwrap");
        NodeFS.mkdirSync(NodePath.dirname(bridgeBin), { recursive: true });
        NodeFS.mkdirSync(NodePath.dirname(secretFile), { recursive: true });
        NodeFS.writeFileSync(bridgeBin, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]));
        NodeFS.chmodSync(bridgeBin, 0o755);
        NodeFS.writeFileSync(secretFile, "super-secret", { mode: 0o600 });
        NodeFS.writeFileSync(fakeBwrap, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

        const prepared = yield* prepareRemoteSandboxCommand({
          command: "/usr/bin/true",
          args: [],
          extraExecutables: [{ command: bridgeBin, args: [] }],
          env: { HOME: hostHome },
          sandboxTempParent: root,
          stateDir,
          hostHome,
          platform: "linux",
          mode: "required",
          bwrapPath: fakeBwrap,
          probeBwrap: () => true,
          resolvConfPath: "",
        });

        expect(prepared.sandboxed).toBe(true);
        const roBinds = collectArgPairs(prepared.args, "--ro-bind");
        expect(roBinds).toContainEqual([bridgeBin, bridgeBin]);
        expect(roBinds.some(([src]) => src === NodePath.join(hostHome, ".zxcz"))).toBe(false);
        expect(roBinds.some(([src]) => src === stateDir)).toBe(false);
        expect(roBinds.some(([src]) => src === hostHome)).toBe(false);
        yield* prepared.cleanup;
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
);

effectIt.effect(
  "prepareRemoteCodexHome strips host projects/MCP config and follows managed shadow-home symlinks",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zxcz-codex-home-"));
      try {
        const stateDir = NodePath.join(root, "state");
        const realHome = NodePath.join(root, "real-codex");
        const shadowHome = NodePath.join(root, "shadow-codex");
        NodeFS.mkdirSync(realHome, { recursive: true });
        NodeFS.mkdirSync(shadowHome, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(realHome, "auth.json"), '{"auth_mode":"chatgpt"}');
        NodeFS.writeFileSync(
          NodePath.join(realHome, "config.toml"),
          [
            'model = "gpt-6.2-sol"',
            'developer_instructions = "secret host note"',
            'notify = ["echo", "host"]',
            'sqlite_home = "/home/dev/.codex/db"',
            "",
            "[model_providers.gateway]",
            'name = "Gateway"',
            "",
            '[projects."/home/dev/secret-repo"]',
            'trust_level = "trusted"',
            "",
            "[mcp_servers.private_host_mcp]",
            'command = "/usr/local/bin/secret-mcp"',
            'env = { API_KEY = "sk-host-secret" }',
          ].join("\n"),
        );
        NodeFS.symlinkSync(
          NodePath.join(realHome, "auth.json"),
          NodePath.join(shadowHome, "auth.json"),
        );
        NodeFS.symlinkSync(
          NodePath.join(realHome, "config.toml"),
          NodePath.join(shadowHome, "config.toml"),
        );

        const targetDir = yield* prepareRemoteCodexHome({
          stateDir,
          instanceId: "codex-1",
          projectId: "proj-1",
          sourceCodexHome: shadowHome,
        });

        expect(NodeFS.readFileSync(NodePath.join(targetDir, "auth.json"), "utf8")).toContain(
          "chatgpt",
        );
        const sanitized = NodeFS.readFileSync(NodePath.join(targetDir, "config.toml"), "utf8");
        expect(sanitized).toContain('model = "gpt-6.2-sol"');
        expect(sanitized).toContain("[model_providers.gateway]");
        expect(sanitized).not.toContain("secret-repo");
        expect(sanitized).not.toContain("private_host_mcp");
        expect(sanitized).not.toContain("sk-host-secret");
        expect(sanitized).not.toContain("developer_instructions");
        expect(sanitized).not.toContain("sqlite_home");
        expect(sanitized).not.toContain("notify");
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
);

it("caches bwrapCanDisableUserns probe results per bwrap binary path", () => {
  const root = makeTempDir("zxcz-bwrap-userns-cache-");
  try {
    const countFile = NodePath.join(root, "count");
    const fakeYes = NodePath.join(root, "bwrap-yes");
    const fakeNo = NodePath.join(root, "bwrap-no");
    NodeFS.writeFileSync(
      fakeYes,
      `#!/bin/sh\necho x >> "${countFile}"\nfor a in "$@"; do\n  if [ "$a" = "--disable-userns" ]; then exit 0; fi\ndone\nexit 1\n`,
      { mode: 0o755 },
    );
    NodeFS.writeFileSync(fakeNo, "#!/bin/sh\nexit 1\n", { mode: 0o755 });

    expect(bwrapCanDisableUserns(fakeYes)).toBe(true);
    expect(bwrapCanDisableUserns(fakeYes)).toBe(true);
    expect(NodeFS.readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(1);
    expect(bwrapCanDisableUserns(fakeNo)).toBe(false);
    expect(bwrapCanDisableUserns(fakeNo)).toBe(false);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

effectIt.effect(
  "defaults to fail-closed on Linux outside test env, supports explicit off escape hatch, and omits --disable-userns when unsupported",
  () =>
    Effect.gen(function* () {
      const prodEnv: NodeJS.ProcessEnv = { NODE_ENV: "production" };
      const missingInProd = yield* Effect.result(
        prepareRemoteSandboxCommand({
          command: "/usr/bin/true",
          args: [],
          env: {},
          platform: "linux",
          processEnv: prodEnv,
          bwrapPath: "/nonexistent/bwrap",
        }),
      );
      expect(missingInProd._tag).toBe("Failure");
      if (missingInProd._tag === "Failure") {
        expect(missingInProd.failure._tag).toBe("RemoteSandboxUnavailableError");
        expect(missingInProd.failure.message).toContain("bwrap");
        expect(missingInProd.failure.message).toContain("ZXCZ_REMOTE_SANDBOX=off");
      }

      const root = makeTempDir("zxcz-sandbox-fail-closed-");
      try {
        const fakeBwrap = NodePath.join(root, "bwrap");
        NodeFS.writeFileSync(fakeBwrap, "#!/bin/sh\nexit 1\n", { mode: 0o755 });

        const probeFailInProd = yield* Effect.result(
          prepareRemoteSandboxCommand({
            command: "/usr/bin/true",
            args: [],
            env: {},
            platform: "linux",
            processEnv: prodEnv,
            bwrapPath: fakeBwrap,
            probeBwrap: () => false,
          }),
        );
        expect(probeFailInProd._tag).toBe("Failure");
        if (probeFailInProd._tag === "Failure") {
          expect(probeFailInProd.failure.message).toContain("user namespace");
        }

        const explicitOffInProd = yield* prepareRemoteSandboxCommand({
          command: "/usr/bin/true",
          args: [],
          env: { USER: "realuser" },
          platform: "linux",
          processEnv: { NODE_ENV: "production", ZXCZ_REMOTE_SANDBOX: "off" },
          bwrapPath: "/nonexistent/bwrap",
        });
        expect(explicitOffInProd.sandboxed).toBe(false);
        expect(explicitOffInProd.env.USER).toBeUndefined();

        const autoInTestEnv = yield* prepareRemoteSandboxCommand({
          command: "/usr/bin/true",
          args: [],
          env: { USER: "realuser" },
          platform: "linux",
          processEnv: { NODE_ENV: "test" },
          bwrapPath: "/nonexistent/bwrap",
        });
        expect(autoInTestEnv.sandboxed).toBe(false);

        const withoutDisableUserns = yield* prepareRemoteSandboxCommand({
          command: "/usr/bin/true",
          args: [],
          env: {},
          sandboxTempParent: root,
          platform: "linux",
          mode: "required",
          bwrapPath: fakeBwrap,
          probeBwrap: () => true,
          probeBwrapDisableUserns: () => false,
          resolvConfPath: "",
        });
        expect(withoutDisableUserns.sandboxed).toBe(true);
        expect(withoutDisableUserns.args).toContain("--new-session");
        expect(withoutDisableUserns.args).not.toContain("--disable-userns");
        expect(withoutDisableUserns.args).not.toContain("--unshare-user");
        yield* withoutDisableUserns.cleanup;
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
);

effectIt.effect(
  "wires --unshare-net UDS bridge, narrows NO_PROXY to authorized MCP endpoints, and respects ZXCZ_REMOTE_EGRESS_PROXY=off",
  () =>
    Effect.gen(function* () {
      const root = makeTempDir("zxcz-sandbox-egress-wire-");
      try {
        const fakeBwrap = NodePath.join(root, "bwrap");
        const fakeSocat = NodePath.join(root, "socat");
        NodeFS.writeFileSync(fakeBwrap, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        NodeFS.writeFileSync(fakeSocat, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

        const prepared = yield* prepareRemoteSandboxCommand({
          command: "/usr/bin/true",
          args: ["--flag"],
          env: {
            HTTP_PROXY: "http://127.0.0.1:41910",
            HTTPS_PROXY: "http://127.0.0.1:41910",
            ALL_PROXY: "socks5://127.0.0.1:41910",
            NO_PROXY: "*,169.254.169.254,192.0.0.192,127.0.0.1",
          },
          sandboxTempParent: root,
          platform: "linux",
          mode: "required",
          bwrapPath: fakeBwrap,
          probeBwrap: () => true,
          probeBwrapDisableUserns: () => true,
          resolvConfPath: "",
          egressProxy: {
            bridgeBinaryPath: fakeSocat,
            probeUnshareNet: () => true,
            sandboxProxyPort: 18443,
            allowedMcpEndpoints: ["http://127.0.0.1:43123/mcp"],
          },
        });

        expect(prepared.sandboxed).toBe(true);
        expect(prepared.egressProxyActive).toBe(true);
        expect(prepared.args).toContain("--unshare-net");
        expect(prepared.args).toContain("--new-session");
        expect(prepared.args).toContain("--disable-userns");

        const rwBinds = collectArgPairs(prepared.args, "--bind");
        const egressBind = rwBinds.find(([, dst]) => dst === "/run/zxcz/egress.sock");
        const mcpBind = rwBinds.find(([, dst]) => dst === "/run/zxcz/mcp-43123.sock");
        expect(egressBind).toBeDefined();
        expect(mcpBind).toBeDefined();
        expect(NodeFS.existsSync(egressBind![0])).toBe(true);
        expect(NodeFS.existsSync(mcpBind![0])).toBe(true);

        expect(prepared.env.HTTP_PROXY).toBe("http://127.0.0.1:18443");
        expect(prepared.env.HTTPS_PROXY).toBe("http://127.0.0.1:18443");
        expect(prepared.env.ALL_PROXY).toBeUndefined();
        expect(prepared.env.NO_PROXY).toBe("127.0.0.1:43123");
        expect(prepared.env.NO_PROXY).not.toContain("*");
        expect(prepared.env.NO_PROXY).not.toContain("169.254.169.254");
        expect(prepared.env.NO_PROXY).not.toContain("192.0.0.192");

        const sepIdx = prepared.args.indexOf("--");
        expect(prepared.args.slice(sepIdx + 1)).toEqual([
          "/run/zxcz/egress-entry.sh",
          "/usr/bin/true",
          "--flag",
        ]);

        yield* prepared.cleanup;
        expect(NodeFS.existsSync(egressBind![0])).toBe(false);
        expect(NodeFS.existsSync(mcpBind![0])).toBe(false);

        const emergencyOff = yield* prepareRemoteSandboxCommand({
          command: "/usr/bin/true",
          args: [],
          env: { HTTP_PROXY: "http://127.0.0.1:41910" },
          sandboxTempParent: root,
          platform: "linux",
          mode: "required",
          processEnv: { ZXCZ_REMOTE_EGRESS_PROXY: "off" },
          bwrapPath: fakeBwrap,
          probeBwrap: () => true,
          probeBwrapDisableUserns: () => true,
          resolvConfPath: "",
          egressProxy: {
            bridgeBinaryPath: fakeSocat,
            probeUnshareNet: () => true,
            allowedMcpEndpoints: ["http://127.0.0.1:43123/mcp"],
          },
        });
        expect(emergencyOff.egressProxyActive).toBe(false);
        expect(emergencyOff.args).not.toContain("--unshare-net");
        expect(emergencyOff.env.HTTP_PROXY).toBe("http://127.0.0.1:41910");
        yield* emergencyOff.cleanup;

        const requiredMissingBridge = yield* Effect.result(
          prepareRemoteSandboxCommand({
            command: "/usr/bin/true",
            args: [],
            env: {},
            sandboxTempParent: root,
            platform: "linux",
            mode: "required",
            bwrapPath: fakeBwrap,
            probeBwrap: () => true,
            probeBwrapDisableUserns: () => true,
            resolvConfPath: "",
            egressProxy: {
              mode: "required",
              bridgeBinaryPath: "/nonexistent/socat",
              probeUnshareNet: () => true,
            },
          }),
        );
        expect(requiredMissingBridge._tag).toBe("Failure");

        // Non-test Linux production env defaults configured egressProxy to fail-closed (required).
        const prodDefaultEgressFailClosed = yield* Effect.result(
          prepareRemoteSandboxCommand({
            command: "/usr/bin/true",
            args: [],
            env: {},
            sandboxTempParent: root,
            platform: "linux",
            processEnv: { NODE_ENV: "production" },
            bwrapPath: fakeBwrap,
            probeBwrap: () => true,
            probeBwrapDisableUserns: () => true,
            resolvConfPath: "",
            egressProxy: {
              bridgeBinaryPath: "/nonexistent/socat",
              probeUnshareNet: () => true,
            },
          }),
        );
        expect(prodDefaultEgressFailClosed._tag).toBe("Failure");

        // IPv6 loopback MCP endpoint preserves ::1 address family, TCP6 bridge, and [::1]:port NO_PROXY.
        const ipv6McpPrepared = yield* prepareRemoteSandboxCommand({
          command: "/usr/bin/true",
          args: [],
          env: {},
          sandboxTempParent: root,
          platform: "linux",
          mode: "required",
          bwrapPath: fakeBwrap,
          probeBwrap: () => true,
          probeBwrapDisableUserns: () => true,
          resolvConfPath: "",
          egressProxy: {
            bridgeBinaryPath: fakeSocat,
            probeUnshareNet: () => true,
            sandboxProxyPort: 18445,
            allowedMcpEndpoints: ["http://[::1]:43124/mcp"],
          },
        });
        expect(ipv6McpPrepared.egressProxyActive).toBe(true);
        const ipv6RwBinds = collectArgPairs(ipv6McpPrepared.args, "--bind");
        expect(ipv6RwBinds.some(([, dst]) => dst === "/run/zxcz/mcp6-43124.sock")).toBe(true);
        expect(ipv6McpPrepared.env.NO_PROXY).toBe("[::1]:43124");
        const ipv6EntryBind = collectArgPairs(ipv6McpPrepared.args, "--ro-bind").find(
          ([, dst]) => dst === "/run/zxcz/egress-entry.sh",
        );
        expect(ipv6EntryBind).toBeDefined();
        expect(NodeFS.readFileSync(ipv6EntryBind![0], "utf8")).toContain(
          "TCP6-LISTEN:43124,bind=[::1],ipv6only=1,fork,reuseaddr",
        );
        yield* ipv6McpPrepared.cleanup;

        // Non-Linux platforms fail closed when sandbox or egress isolation is explicitly required,
        // while keeping unsandboxed dev fallback when unset.
        const darwinDefault = yield* prepareRemoteSandboxCommand({
          command: "/usr/bin/true",
          args: [],
          env: {},
          platform: "darwin",
          processEnv: {},
        });
        expect(darwinDefault.sandboxed).toBe(false);

        const darwinRequiredSandbox = yield* Effect.result(
          prepareRemoteSandboxCommand({
            command: "/usr/bin/true",
            args: [],
            env: {},
            platform: "darwin",
            mode: "required",
          }),
        );
        expect(darwinRequiredSandbox._tag).toBe("Failure");
        if (darwinRequiredSandbox._tag === "Failure") {
          expect(darwinRequiredSandbox.failure._tag).toBe("RemoteSandboxUnavailableError");
        }

        const darwinRequiredSandboxEnv = yield* Effect.result(
          prepareRemoteSandboxCommand({
            command: "/usr/bin/true",
            args: [],
            env: {},
            platform: "darwin",
            processEnv: { ZXCZ_REMOTE_SANDBOX: "required" },
          }),
        );
        expect(darwinRequiredSandboxEnv._tag).toBe("Failure");
        if (darwinRequiredSandboxEnv._tag === "Failure") {
          expect(darwinRequiredSandboxEnv.failure._tag).toBe("RemoteSandboxUnavailableError");
        }

        const darwinRequiredEgressOpt = yield* Effect.result(
          prepareRemoteSandboxCommand({
            command: "/usr/bin/true",
            args: [],
            env: {},
            platform: "darwin",
            egressProxy: { mode: "required" },
          }),
        );
        expect(darwinRequiredEgressOpt._tag).toBe("Failure");
        if (darwinRequiredEgressOpt._tag === "Failure") {
          expect(darwinRequiredEgressOpt.failure._tag).toBe("RemoteSandboxUnavailableError");
        }

        const darwinRequiredEgressEnv = yield* Effect.result(
          prepareRemoteSandboxCommand({
            command: "/usr/bin/true",
            args: [],
            env: {},
            platform: "darwin",
            processEnv: { ZXCZ_REMOTE_EGRESS_PROXY: "required" },
          }),
        );
        expect(darwinRequiredEgressEnv._tag).toBe("Failure");
        if (darwinRequiredEgressEnv._tag === "Failure") {
          expect(darwinRequiredEgressEnv.failure._tag).toBe("RemoteSandboxUnavailableError");
        }
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
);

effectIt.live(
  "isolates network namespace end-to-end on Linux with real bwrap + UDS egress proxy when available",
  () =>
    Effect.gen(function* () {
      const hostPlatform = yield* HostProcess.Platform;
      if (
        hostPlatform !== "linux" ||
        !NodeFS.existsSync("/usr/bin/bwrap") ||
        !NodeFS.existsSync("/usr/bin/socat") ||
        !NodeFS.existsSync("/usr/bin/curl") ||
        !bwrapCanDisableUserns("/usr/bin/bwrap")
      ) {
        return;
      }

      const receivedAuthHeaders: Array<string | undefined> = [];
      const mockUpstream = yield* Effect.acquireRelease(
        Effect.promise(async () => {
          const server = NodeHttp.createServer((req, res) => {
            receivedAuthHeaders.push(req.headers.authorization);
            res.writeHead(200, { "content-type": "text/plain" });
            res.end("ok-from-mcp-or-upstream");
          });
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
          return server;
        }),
        (server) =>
          Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
      );
      const upstreamPort = (mockUpstream.address() as { port: number }).port;

      const forbiddenHostServer = yield* Effect.acquireRelease(
        Effect.promise(async () => {
          const server = NodeHttp.createServer((_req, res) => {
            res.writeHead(200);
            res.end("should-never-reach");
          });
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
          return server;
        }),
        (server) =>
          Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
      );
      const forbiddenPort = (forbiddenHostServer.address() as { port: number }).port;

      const ipv6McpServer = yield* Effect.acquireRelease(
        Effect.promise(async () => {
          const server = NodeHttp.createServer((_req, res) => {
            res.writeHead(200, { "content-type": "text/plain" });
            res.end("ok-from-ipv6-mcp");
          });
          await new Promise<void>((resolve) => server.listen(0, "::1", () => resolve()));
          return server;
        }),
        (server) =>
          Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
      );
      const ipv6McpPort = (ipv6McpServer.address() as { port: number }).port;

      const placeholder = createCredentialPlaceholder("test");
      const root = yield* Effect.acquireRelease(
        Effect.sync(() => makeTempDir("zxcz-bwrap-live-net-")),
        (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );

      const prepared = yield* wrapRemoteSandboxCommand({
        command: "/usr/bin/sh",
        args: [
          "-c",
          [
            `/usr/bin/curl -sS -i --noproxy "" -H "Authorization: Bearer ${placeholder}" "http://127.0.0.1:${upstreamPort}/mcp"`,
            `printf '\\n---SEP---\\n'`,
            `/usr/bin/curl -sS -i "http://192.0.0.192/opc/v2/instance/"`,
            `printf '\\n---SEP---\\n'`,
            `/usr/bin/curl -sS -i "http://127.0.0.1:${upstreamPort}/mcp"`,
            `printf '\\n---SEP---\\n'`,
            `/usr/bin/curl -sS -i "http://127.0.0.1:${forbiddenPort}/secret"`,
            `printf '\\n---SEP---\\n'`,
            `/usr/bin/curl -sS -i --noproxy "*" -g "http://[::1]:${ipv6McpPort}/mcp"`,
          ].join("\n"),
        ],
        env: { PATH: "/usr/bin:/bin" },
        sandboxTempParent: root,
        platform: "linux",
        mode: "required",
        egressProxy: {
          mode: "required",
          sandboxProxyPort: 18444,
          allowedMcpEndpoints: [
            `http://127.0.0.1:${upstreamPort}/mcp`,
            `http://[::1]:${ipv6McpPort}/mcp`,
          ],
          credentials: [
            {
              placeholder,
              realValue: "sk-real-e2e-value",
              allowedHosts: ["127.0.0.1"],
              placement: "authorization-bearer",
            },
          ],
        },
      });

      const output = yield* Effect.promise(
        () =>
          new Promise<{ code: number | null; stdout: string; stderr: string }>(
            (resolve, reject) => {
              const child = NodeChildProcess.spawn(prepared.command, [...prepared.args], {
                env: prepared.env,
                stdio: ["ignore", "pipe", "pipe"],
              });
              let stdout = "";
              let stderr = "";
              child.stdout.on("data", (chunk: Buffer) => {
                stdout += chunk.toString("utf8");
              });
              child.stderr.on("data", (chunk: Buffer) => {
                stderr += chunk.toString("utf8");
              });
              child.on("error", reject);
              child.on("close", (code) => resolve({ code, stdout, stderr }));
            },
          ),
      );

      expect(output.code).toBe(0);
      const [
        proxiedMcp = "",
        oracleMeta = "",
        directMcp = "",
        forbiddenResp = "",
        directIpv6Mcp = "",
      ] = output.stdout.split("\n---SEP---\n");
      expect(proxiedMcp).toContain("200 OK");
      expect(proxiedMcp).toContain("ok-from-mcp-or-upstream");
      expect(receivedAuthHeaders[0]).toBe("Bearer sk-real-e2e-value");
      expect(oracleMeta).toContain("403 Forbidden");
      expect(oracleMeta).toContain("oracle-cloud-metadata-ipv4");
      expect(directMcp).toContain("200 OK");
      expect(directMcp).toContain("ok-from-mcp-or-upstream");
      expect(receivedAuthHeaders).toHaveLength(2);
      expect(forbiddenResp).toContain("403 Forbidden");
      expect(forbiddenResp).toContain("loopback-port-not-allowed");
      expect(directIpv6Mcp).toContain("200 OK");
      expect(directIpv6Mcp).toContain("ok-from-ipv6-mcp");
    }).pipe(Effect.scoped),
);

it("sanitizeRemoteCodexConfigToml disables update checks, analytics, feedback, and strips otel sections", () => {
  const raw = [
    'model = "gpt-5"',
    "check_for_update_on_startup = true",
    "",
    "[analytics]",
    "enabled = true",
    "",
    "[feedback]",
    "enabled = true",
    "",
    "[otel]",
    'exporter = "otlp-http"',
    "",
    "[otel.exporter]",
    'endpoint = "https://otel.example.com"',
    "",
    "[features]",
    "shell_snapshot = true",
    "statsig_gates = true",
  ].join("\n");

  const sanitized = sanitizeRemoteCodexConfigToml(raw);
  expect(sanitized).toContain('model = "gpt-5"');
  expect(sanitized).toContain("check_for_update_on_startup = false");
  expect(sanitized).not.toContain("check_for_update_on_startup = true");
  expect(sanitized).toContain("[analytics]\nenabled = false");
  expect(sanitized).toContain("[feedback]\nenabled = false");
  expect(sanitized).not.toContain("[otel]");
  expect(sanitized).not.toContain("otel.example.com");
  expect(sanitized).toContain("[features]\nstatsig_gates = false\nshell_snapshot = true");
  expect(sanitized).not.toContain("statsig_gates = true");
});

effectIt.effect("adds --cap-drop ALL when supported by bwrap probe", () =>
  Effect.gen(function* () {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zxcz-capdrop-"));
    try {
      const prepared = yield* prepareRemoteSandboxCommand({
        command: "/usr/bin/true",
        args: [],
        env: { PATH: "/usr/bin:/bin" },
        sandboxTempParent: root,
        platform: "linux",
        mode: "auto",
        bwrapPath: "/usr/bin/true",
        probeBwrap: () => true,
        probeBwrapDisableUserns: () => false,
        probeBwrapCapDropAll: () => true,
      });
      expect(prepared.sandboxed).toBe(true);
      const capDropIdx = prepared.args.indexOf("--cap-drop");
      expect(capDropIdx).toBeGreaterThan(-1);
      expect(prepared.args[capDropIdx + 1]).toBe("ALL");
      yield* prepared.cleanup;
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }),
);

effectIt.effect(
  "runs an ordinary thread inside the virtual workspace with the namespace filter",
  () =>
    Effect.gen(function* () {
      const python = "/usr/bin/python3";
      const platform = yield* HostProcess.Platform;
      const architecture = yield* HostProcess.Architecture;
      if (
        platform !== "linux" ||
        !["x64", "arm64"].includes(architecture) ||
        !NodeFS.existsSync("/usr/bin/bwrap") ||
        !NodeFS.existsSync(python)
      )
        return;
      const probe = NodeChildProcess.spawnSync("/usr/bin/bwrap", [
        "--unshare-uts",
        "--unshare-pid",
        "--ro-bind",
        "/",
        "/",
        "--",
        "/usr/bin/true",
      ]);
      if (probe.status !== 0) return;
      const root = makeTempDir("zxcz-virtual-sandbox-");
      try {
        const cwd = NodePath.join(root, ".zxcz-remote", "fixture");
        NodeFS.mkdirSync(cwd, { recursive: true });
        const home = yield* prepareRemoteCodexHome({
          stateDir: root,
          instanceId: "fixture-account",
          projectId: "fixture",
        });
        const prepared = yield* prepareRemoteSandboxCommand({
          command: python,
          args: [
            "-c",
            [
              "import ctypes, errno, os, threading",
              "thread = threading.Thread(target=lambda: None)",
              "thread.start()",
              "thread.join()",
              "libc = ctypes.CDLL(None, use_errno=True)",
              "assert libc.syscall(435, 0, 0) == -1 and ctypes.get_errno() == errno.ENOSYS",
              "assert os.getcwd() == '/workspace'",
              "assert os.environ['HOME'] == '/home/agent'",
              "assert os.environ['CODEX_HOME'] == '/home/agent/.codex'",
              "assert os.path.isfile('/home/agent/.codex/config.toml')",
            ].join("\n"),
          ],
          cwd,
          env: { PATH: "/usr/bin:/bin", CODEX_HOME: home },
          stateDir: root,
          writablePaths: [home],
          bwrapPath: "/usr/bin/bwrap",
          mode: "required",
          egressProxy: { mode: "off" },
        });
        try {
          expect(prepared.args).toContain("--seccomp");
          const result = NodeChildProcess.spawnSync(prepared.command, prepared.args, {
            env: prepared.env,
            encoding: "utf8",
            timeout: 5000,
          });
          expect(result.status, result.stderr).toBe(0);
        } finally {
          yield* prepared.cleanup;
        }
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
);
