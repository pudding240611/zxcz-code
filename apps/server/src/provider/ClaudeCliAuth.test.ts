// @effect-diagnostics nodeBuiltinImport:off - tests create temporary fake Claude CLI scripts.
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import {
  CLAUDE_AUTH_CODE_FIELD,
  CLAUDE_CLI_CLAUDEAI_METHOD_ID,
  CLAUDE_CLI_CONSOLE_METHOD_ID,
  makeClaudeCliAuth,
  parseClaudeAuthorizationUrl,
  validateClaudeAuthCode,
} from "./ClaudeCliAuth.ts";

const testLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const instanceId = ProviderInstanceId.make("claude_test");

const makeFakeClaudeScript = Effect.fn("ClaudeCliAuthTest.makeFakeClaudeScript")(function* (
  dir: string,
  body: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const scriptPath = NodePath.join(dir, "fake-claude.mjs");
  yield* fs.writeFileString(scriptPath, `#!/usr/bin/env node\n${body}\n`);
  yield* fs.chmod(scriptPath, 0o755);
  return scriptPath;
});

describe("ClaudeCliAuth pure helpers", () => {
  it("parses official Claude subscription and Console OAuth URLs", () => {
    assert.strictEqual(
      parseClaudeAuthorizationUrl(
        "https://claude.ai/oauth/authorize?z-EsgpMQdo39mQelkVU0xOocDkkuGu1MD-R6usYdHBOoA",
      ),
      "https://claude.ai/oauth/authorize?z-EsgpMQdo39mQelkVU0xOocDkkuGu1MD-R6usYdHBOoA",
    );
    assert.strictEqual(
      parseClaudeAuthorizationUrl(
        "\u001b[94mhttps://platform.claude.com/oauth/authorize?T-3lpJ_ZNqBaNsACajK6Q12zaq0cRMy1XFZVVr-raGfvk\u001b[0m",
      ),
      "https://platform.claude.com/oauth/authorize?T-3lpJ_ZNqBaNsACajK6Q12zaq0cRMy1XFZVVr-raGfvk",
    );
    assert.strictEqual(
      parseClaudeAuthorizationUrl("https://console.anthropic.com/oauth/authorize?code=1"),
      "https://console.anthropic.com/oauth/authorize?code=1",
    );
    assert.isUndefined(parseClaudeAuthorizationUrl("https://claude.ai/oauth/authorize"));
    assert.isUndefined(parseClaudeAuthorizationUrl("https://evil.example/oauth/authorize?x=1"));
    assert.isUndefined(
      parseClaudeAuthorizationUrl("https://user:pass@claude.ai/oauth/authorize?x=1"),
    );
  });

  it("validates code#state format and blocks whitespace/control injection", () => {
    assert.strictEqual(validateClaudeAuthCode("  abcd1234#state5678  "), "abcd1234#state5678");
    assert.isUndefined(validateClaudeAuthCode("missinghash"));
    assert.isUndefined(validateClaudeAuthCode("one#two#three"));
    assert.isUndefined(validateClaudeAuthCode("ab#state5678"));
    assert.isUndefined(validateClaudeAuthCode("abcd1234#state\n5678"));
    assert.isUndefined(validateClaudeAuthCode("abcd 1234#state5678"));
    assert.isUndefined(validateClaudeAuthCode(""));
  });
});

describe("makeClaudeCliAuth", () => {
  it.effect(
    "parses split-chunk URL, rejects invalid code without killing CLI, submits valid code#state, and logs out",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "claude-cli-auth-" });
        const configDir = NodePath.join(root, "claude-config");
        const refreshed = yield* Ref.make(0);

        const binaryPath = yield* makeFakeClaudeScript(
          root,
          `
          import fs from "node:fs";
          import path from "node:path";
          import readline from "node:readline";

          const args = process.argv.slice(2);
          const dir = process.env.CLAUDE_CONFIG_DIR || ${JSON.stringify(configDir)};
          fs.writeFileSync(path.join(dir, "invocation.json"), JSON.stringify({
            args,
            configDirEnv: process.env.CLAUDE_CONFIG_DIR ?? null,
            browser: process.env.BROWSER,
            proxy: process.env.HTTPS_PROXY,
            display: process.env.DISPLAY ?? null,
          }));
          if (args[0] === "auth" && args[1] === "logout") {
            try { fs.unlinkSync(path.join(dir, "credentials.json")); } catch {}
            process.exit(0);
          }
          const isConsole = args.includes("--console");
          const url = isConsole
            ? "https://platform.claude.com/oauth/authorize?T-consoleToken123456"
            : "https://claude.ai/oauth/authorize?z-claudeToken123456";
          process.stdout.write("Opening browser to sign in…\\nIf the browser didn't open, visit:\\n");
          // Split the URL across two chunks to verify chunked reassembly.
          process.stdout.write(url.slice(0, 42));
          setTimeout(() => {
            process.stdout.write(url.slice(42) + "\\nPaste code here if prompted > ");
          }, 15);

          const rl = readline.createInterface({ input: process.stdin });
          rl.once("line", (line) => {
            rl.close();
            if (line.trim() === "validCode123#validState456") {
              fs.writeFileSync(path.join(dir, "credentials.json"), JSON.stringify({ code: line.trim() }));
              process.exit(0);
            } else {
              process.stderr.write("Couldn't log in: That code wasn't accepted.\\n");
              process.exit(1);
            }
          });
          `,
        );

        const hostEnv = yield* HostProcess.Environment;
        const { controller } = yield* makeClaudeCliAuth({
          instanceId,
          binaryPath,
          configDir,
          processEnv: {
            PATH: hostEnv.PATH,
            CLAUDE_CONFIG_DIR: configDir,
            HTTPS_PROXY: "http://proxy.internal:8080",
            DISPLAY: ":0",
          },
          onAuthChanged: Ref.update(refreshed, (n) => n + 1),
        });

        yield* controller.start("owner", Effect.void, CLAUDE_CLI_CLAUDEAI_METHOD_ID);
        const waiting = yield* controller.subscribe("owner").pipe(
          Stream.filter((s) => s.phase === "waiting"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        assert.strictEqual(
          waiting.authorizationUrl,
          "https://claude.ai/oauth/authorize?z-claudeToken123456",
        );
        if (waiting.interaction?.type !== "credentials") {
          assert.fail("expected credentials interaction");
        }
        assert.strictEqual(waiting.interaction.fields[0]?.name, CLAUDE_AUTH_CODE_FIELD);

        // Malformed code fails validation without terminating the child process.
        const badFormat = yield* controller.respond!("owner", {
          instanceId,
          flowId: waiting.flowId!,
          interactionId: waiting.interaction.id,
          response: { type: "credentials", values: { [CLAUDE_AUTH_CODE_FIELD]: "no-hash" } },
        }).pipe(Effect.result);
        assert.strictEqual(badFormat._tag, "Failure");

        // Submitting valid code#state writes to stdin and completes sign-in.
        yield* controller.respond!("owner", {
          instanceId,
          flowId: waiting.flowId!,
          interactionId: waiting.interaction.id,
          response: {
            type: "credentials",
            values: { [CLAUDE_AUTH_CODE_FIELD]: "validCode123#validState456" },
          },
        });

        const succeeded = yield* controller.subscribe("owner").pipe(
          Stream.filter((s) => s.phase === "succeeded"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        assert.strictEqual(succeeded.phase, "succeeded");
        assert.isAtLeast(yield* Ref.get(refreshed), 1);

        const invocation = JSON.parse(
          yield* fs.readFileString(NodePath.join(configDir, "invocation.json")),
        ) as {
          args: string[];
          configDirEnv: string | null;
          browser: string;
          proxy: string;
          display: string | null;
        };
        assert.deepStrictEqual(invocation.args, ["auth", "login", "--claudeai"]);
        assert.strictEqual(invocation.configDirEnv, configDir);
        assert.strictEqual(invocation.browser, "echo");
        assert.strictEqual(invocation.proxy, "http://proxy.internal:8080");
        assert.isNull(invocation.display);

        // Secondary --console method passes --console and surfaces rejected code cleanly.
        yield* controller.start("owner", Effect.void, CLAUDE_CLI_CONSOLE_METHOD_ID);
        const waitingConsole = yield* controller.subscribe("owner").pipe(
          Stream.filter((s) => s.phase === "waiting"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        assert.strictEqual(
          waitingConsole.authorizationUrl,
          "https://platform.claude.com/oauth/authorize?T-consoleToken123456",
        );
        yield* controller.respond!("owner", {
          instanceId,
          flowId: waitingConsole.flowId!,
          interactionId: waitingConsole.interaction!.id,
          response: {
            type: "credentials",
            values: { [CLAUDE_AUTH_CODE_FIELD]: "expiredCode#expiredState" },
          },
        });
        const failed = yield* controller.subscribe("owner").pipe(
          Stream.filter((s) => s.phase === "failed"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        assert.include(failed.message ?? "", "not accepted");

        // Logout runs `claude auth logout` and refreshes state.
        const beforeLogout = yield* Ref.get(refreshed);
        const logoutState = yield* controller.logout(Effect.void);
        assert.strictEqual(logoutState.phase, "idle");
        assert.isAbove(yield* Ref.get(refreshed), beforeLogout);
        assert.isFalse(yield* fs.exists(NodePath.join(configDir, "credentials.json")));
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("cleans up child process on cancellation and reports missing binary", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "claude-cli-cancel-" });
      const configDir = NodePath.join(root, "claude-config");
      const refreshed = yield* Ref.make(0);

      const binaryPath = yield* makeFakeClaudeScript(
        root,
        `
        import fs from "node:fs";
        import path from "node:path";
        process.on("SIGTERM", () => {});
        fs.writeFileSync(path.join(${JSON.stringify(configDir)}, "env-check.json"), JSON.stringify({
          hasConfigDir: "CLAUDE_CONFIG_DIR" in process.env,
        }));
        process.stdout.write("https://claude.ai/oauth/authorize?z-cancelToken123456\\nPaste code here if prompted > ");
        setInterval(() => {}, 1000);
        `,
      );

      const hostEnv = yield* HostProcess.Environment;
      // Default instance leaves CLAUDE_CONFIG_DIR unset so macOS Keychain matches the Agent SDK.
      const { controller } = yield* makeClaudeCliAuth({
        instanceId,
        binaryPath,
        configDir,
        processEnv: { PATH: hostEnv.PATH },
        forceKillAfter: "100 millis",
        onAuthChanged: Ref.update(refreshed, (n) => n + 1),
      });

      const started = yield* controller.start("owner");
      yield* controller.subscribe("owner").pipe(
        Stream.filter((s) => s.phase === "waiting"),
        Stream.runHead,
      );
      yield* controller.cancel("owner", started.flowId!);
      assert.isAtLeast(yield* Ref.get(refreshed), 1);
      const envCheck = JSON.parse(
        yield* fs.readFileString(NodePath.join(configDir, "env-check.json")),
      ) as { hasConfigDir: boolean };
      assert.isFalse(envCheck.hasConfigDir);

      const missing = yield* makeClaudeCliAuth({
        instanceId,
        binaryPath: NodePath.join(root, "missing-claude-bin"),
        configDir,
        processEnv: { PATH: hostEnv.PATH },
        onAuthChanged: Effect.void,
      });
      yield* missing.controller.start("owner");
      const failed = yield* missing.controller.subscribe("owner").pipe(
        Stream.filter((s) => s.phase === "failed"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.include(failed.message ?? "", "Binary path");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
