// @effect-diagnostics nodeBuiltinImport:off - tests create real local loopback HTTP servers and fake CLI helper scripts.
import * as NodeHttp from "node:http";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, ProviderSetupError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import {
  CODEX_CLI_BROWSER_METHOD_ID,
  CODEX_CLI_DEVICE_AUTH_METHOD_ID,
  forwardCodexCallback,
  makeCodexCliAuth,
  makeCodexCliPortLock,
  parseCodexAuthorizationUrl,
  parseCodexDeviceUrl,
  parseCodexDeviceUserCode,
  validateCodexCallbackUrl,
} from "./CodexCliAuth.ts";

const testLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const instanceId = ProviderInstanceId.make("codex_test");

const makeFakeCodexScript = Effect.fn("CodexCliAuthTest.makeFakeCodexScript")(function* (
  dir: string,
  body: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const scriptPath = NodePath.join(dir, "fake-codex.mjs");
  yield* fs.writeFileString(scriptPath, `#!/usr/bin/env node\n${body}\n`);
  yield* fs.chmod(scriptPath, 0o755);
  return scriptPath;
});

const startLoopbackServer = (
  handler: (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => void,
) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        new Promise<{ readonly server: NodeHttp.Server; readonly port: number }>(
          (resolve, reject) => {
            const server = NodeHttp.createServer(handler);
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => {
              const addr = server.address();
              if (!addr || typeof addr === "string") {
                reject(
                  new ProviderSetupError({
                    instanceId,
                    operation: "test-server",
                    detail: "No loopback port allocated.",
                  }),
                );
                return;
              }
              resolve({ server, port: addr.port });
            });
          },
        ),
      catch: (cause) =>
        new ProviderSetupError({
          instanceId,
          operation: "test-server",
          detail: "Failed to start loopback test server.",
          cause,
        }),
    }),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
  );

describe("CodexCliAuth pure helpers", () => {
  it("parses official OpenAI authorization URLs and rejects invalid ones", () => {
    const valid =
      "https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_EMoamEEZ73f0CkXaXp7hrann&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=state-1234567890&originator=codex_cli_rs";
    const parsed = parseCodexAuthorizationUrl(`\u001b[94m${valid}\u001b[0m`);
    assert.deepStrictEqual(parsed, {
      authorizationUrl: valid,
      redirectUri: "http://127.0.0.1:1455/auth/callback",
      port: 1455,
      state: "state-1234567890",
    });

    // Supports fallback port 1457.
    const port1457 = valid.replace("1455", "1457");
    assert.strictEqual(parseCodexAuthorizationUrl(port1457)?.port, 1457);

    // Rejects unsupported port, wrong origin, and missing state.
    assert.isUndefined(parseCodexAuthorizationUrl(valid.replace("1455", "9999")));
    assert.isUndefined(
      parseCodexAuthorizationUrl(valid.replace("https://auth.openai.com", "https://evil.example")),
    );
    assert.isUndefined(parseCodexAuthorizationUrl(valid.replace("&state=state-1234567890", "")));
  });

  it("parses ANSI-colored device auth URL and one-time code", () => {
    assert.strictEqual(
      parseCodexDeviceUrl("   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m"),
      "https://auth.openai.com/codex/device",
    );
    assert.strictEqual(
      parseCodexDeviceUserCode("   \u001b[94mMQA0-APFR7\u001b[0m  "),
      "MQA0-APFR7",
    );
    assert.isUndefined(parseCodexDeviceUserCode("not a code"));
  });

  it.effect("validates pasted localhost and 127.0.0.1 callback URLs strictly", () =>
    Effect.gen(function* () {
      const pending = {
        authorizationUrl: "https://auth.openai.com/oauth/authorize?...",
        redirectUri: "http://127.0.0.1:1455/auth/callback",
        port: 1455,
        state: "expected-state-token",
      };

      const localhostUrl = yield* validateCodexCallbackUrl(
        instanceId,
        pending,
        "http://localhost:1455/auth/callback?code=abc123&state=expected-state-token",
      );
      assert.strictEqual(localhostUrl.searchParams.get("code"), "abc123");

      // Also accepts pasted URL without scheme.
      const bareUrl = yield* validateCodexCallbackUrl(
        instanceId,
        pending,
        "127.0.0.1:1455/auth/callback?code=def456&state=expected-state-token",
      );
      assert.strictEqual(bareUrl.searchParams.get("code"), "def456");

      // Rejects wrong state, wrong port, wrong path, and missing code/error.
      const badCases = [
        "http://localhost:1455/auth/callback?code=abc&state=wrong",
        "http://localhost:1457/auth/callback?code=abc&state=expected-state-token",
        "http://localhost:1455/other?code=abc&state=expected-state-token",
        "http://localhost:1455/auth/callback?state=expected-state-token",
        "http://example.com:1455/auth/callback?code=abc&state=expected-state-token",
      ];
      for (const bad of badCases) {
        const result = yield* validateCodexCallbackUrl(instanceId, pending, bad).pipe(
          Effect.result,
        );
        assert.strictEqual(result._tag, "Failure", `expected failure for ${bad}`);
      }
    }),
  );

  it.effect("follows Codex's loopback 302 /success redirect without leaking Location", () =>
    Effect.gen(function* () {
      const seenPaths: string[] = [];
      const { port } = yield* startLoopbackServer((req, res) => {
        seenPaths.push(req.url ?? "");
        if (req.url?.startsWith("/auth/callback")) {
          res.writeHead(302, {
            location: `http://127.0.0.1:${port}/success?id_token=super-secret-jwt`,
          });
          res.end();
          return;
        }
        if (req.url?.startsWith("/success")) {
          res.writeHead(200).end("ok");
          return;
        }
        res.writeHead(404).end();
      });

      yield* forwardCodexCallback(
        instanceId,
        new URL(`http://localhost:${port}/auth/callback?code=ok&state=st`),
        port,
      );
      assert.strictEqual(seenPaths.length, 2);
      assert.isTrue(seenPaths[0]!.startsWith("/auth/callback"));
      assert.isTrue(seenPaths[1]!.startsWith("/success?id_token="));
    }).pipe(Effect.scoped),
  );

  it.effect("refuses redirects to non-/success paths or external hosts", () =>
    Effect.gen(function* () {
      const { port } = yield* startLoopbackServer((_req, res) => {
        res.writeHead(302, { location: "https://evil.example/steal?id_token=secret" });
        res.end();
      });

      const exit = yield* forwardCodexCallback(
        instanceId,
        new URL(`http://localhost:${port}/auth/callback?code=ok&state=st`),
        port,
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(exit));
      const detail = String(exit);
      assert.notInclude(detail, "secret");
      assert.notInclude(detail, "evil.example");
    }).pipe(Effect.scoped),
  );
});

describe("makeCodexCliAuth", () => {
  it.effect(
    "completes official browser PKCE sign-in via pasted callback, chmods auth.json, and refreshes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "codex-cli-auth-" });
        const authHome = NodePath.join(root, "shadow-home");
        const portLock = makeCodexCliPortLock();
        const refreshed = yield* Ref.make(0);

        // Fake codex CLI that binds an ephemeral loopback port, prints the authorize URL to stderr,
        // handles /auth/callback -> 302 /success -> writes auth.json -> exits 0.
        const binaryPath = yield* makeFakeCodexScript(
          root,
          `
        import http from "node:http";
        import fs from "node:fs";
        import path from "node:path";

        const args = process.argv.slice(2);
        const home = process.env.CODEX_HOME;
        if (!home || !fs.existsSync(home)) {
          process.stderr.write("CODEX_HOME does not exist\\n");
          process.exit(1);
        }
        fs.writeFileSync(path.join(home, "seen-env.json"), JSON.stringify({
          browser: process.env.BROWSER,
          proxy: process.env.HTTPS_PROXY,
          display: process.env.DISPLAY ?? null,
          args,
        }));
        if (args[0] === "logout") {
          try { fs.unlinkSync(path.join(home, "auth.json")); } catch {}
          process.exit(0);
        }
        const state = "state_test_token_12345";
        const server = http.createServer((req, res) => {
          const url = new URL(req.url, "http://127.0.0.1");
          if (url.pathname === "/auth/callback" && url.searchParams.get("state") === state) {
            const addr = server.address();
            fs.writeFileSync(path.join(home, "auth.json"), JSON.stringify({ ok: true }), { mode: 0o644 });
            res.writeHead(302, { location: "http://127.0.0.1:" + addr.port + "/success?id_token=tok" });
            res.end();
            return;
          }
          if (url.pathname === "/success") {
            res.writeHead(200).end("done");
            setTimeout(() => { server.close(() => process.exit(0)); }, 10);
            return;
          }
          res.writeHead(400).end("bad");
        });
        server.listen(0, "127.0.0.1", () => {
          const addr = server.address();
          const redirect = encodeURIComponent("http://127.0.0.1:" + addr.port + "/auth/callback");
          process.stderr.write(
            "Starting local login server on http://localhost:" + addr.port + ".\\n" +
            "https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_EMoamEEZ73f0CkXaXp7hrann&redirect_uri=" + redirect + "&state=" + state + "&originator=codex_cli_rs\\n"
          );
        });
        `,
        );

        const hostEnv = yield* HostProcess.Environment;
        // Allow ephemeral test ports for this unit test.
        const allowedPorts = new Set(Array.from({ length: 64_511 }, (_, idx) => idx + 1_024));
        const { controller } = yield* makeCodexCliAuth({
          instanceId,
          binaryPath,
          homeLayout: {
            mode: "direct",
            sharedHomePath: authHome,
            effectiveHomePath: authHome,
            continuationKey: `codex:home:${authHome}`,
          },
          processEnv: {
            PATH: hostEnv.PATH,
            HTTPS_PROXY: "http://proxy.internal:8080",
            DISPLAY: ":0",
          },
          launchArgs: '-c cli_auth_credentials_store="keyring" --profile ignored',
          portLock,
          checkPortAvailable: () => Effect.succeed(true),
          allowedCallbackPorts: allowedPorts,
          onAuthChanged: Ref.update(refreshed, (n) => n + 1),
        });

        yield* controller.start("owner", Effect.void, CODEX_CLI_BROWSER_METHOD_ID);
        const waiting = yield* controller.subscribe("owner").pipe(
          Stream.filter((s) => s.phase === "waiting"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        if (waiting.interaction?.type !== "browser") {
          assert.fail("expected browser interaction");
        }
        assert.isTrue(waiting.interaction.acceptsCallback);
        const authUrl = new URL(waiting.interaction.url);
        const redirectUri = new URL(authUrl.searchParams.get("redirect_uri")!);
        const state = authUrl.searchParams.get("state")!;

        // Invalid callback URL fails without killing the running login flow.
        const badComplete = yield* controller
          .complete("owner", {
            flowId: waiting.flowId!,
            callbackUrl: `http://localhost:${redirectUri.port}/auth/callback?code=abc&state=wrong`,
          })
          .pipe(Effect.result);
        assert.strictEqual(badComplete._tag, "Failure");

        // Valid pasted localhost callback completes sign-in.
        yield* controller.complete("owner", {
          flowId: waiting.flowId!,
          callbackUrl: `http://localhost:${redirectUri.port}/auth/callback?code=good-code&state=${state}`,
        });

        const done = yield* controller.subscribe("owner").pipe(
          Stream.filter((s) => s.phase === "succeeded"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        assert.strictEqual(done.phase, "succeeded");
        assert.isAtLeast(yield* Ref.get(refreshed), 1);

        // Late duplicate complete on already-succeeded flow does not fail the UI.
        const duplicate = yield* controller.complete("owner", {
          flowId: waiting.flowId!,
          callbackUrl: `http://localhost:${redirectUri.port}/auth/callback?code=good-code&state=${state}`,
        });
        assert.strictEqual(duplicate.phase, "succeeded");

        // Verify env sanitization + proxy preservation + auth.json 0600 permissions.
        const seenEnv = JSON.parse(
          yield* fs.readFileString(NodePath.join(authHome, "seen-env.json")),
        ) as { browser: string; proxy: string; display: string | null; args: string[] };
        assert.strictEqual(seenEnv.browser, "echo");
        assert.strictEqual(seenEnv.proxy, "http://proxy.internal:8080");
        assert.isNull(seenEnv.display);
        assert.deepStrictEqual(seenEnv.args, ["login", "-c", "cli_auth_credentials_store=keyring"]);
        if ((yield* HostProcess.Platform) !== "win32") {
          const mode = NodeFS.statSync(NodePath.join(authHome, "auth.json")).mode & 0o777;
          assert.strictEqual(mode, 0o600);
        }

        // Logout forwards the same shared config flags, clears credentials, and triggers refresh.
        const beforeLogout = yield* Ref.get(refreshed);
        const logoutState = yield* controller.logout(Effect.void);
        assert.strictEqual(logoutState.phase, "idle");
        assert.isAbove(yield* Ref.get(refreshed), beforeLogout);
        assert.isFalse(yield* fs.exists(NodePath.join(authHome, "auth.json")));
        const logoutEnv = JSON.parse(
          yield* fs.readFileString(NodePath.join(authHome, "seen-env.json")),
        ) as { args: string[] };
        assert.deepStrictEqual(logoutEnv.args, [
          "logout",
          "-c",
          "cli_auth_credentials_store=keyring",
        ]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "enforces single-flight port lock across instances and releases cleanly on cancel",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "codex-cli-lock-" });
        const homeA = NodePath.join(root, "home-a");
        const homeB = NodePath.join(root, "home-b");
        const portLock = makeCodexCliPortLock();
        const refreshedA = yield* Ref.make(0);
        const stoppedB = yield* Ref.make(0);

        const binaryPath = yield* makeFakeCodexScript(
          root,
          `
        import fs from "node:fs";
        import path from "node:path";
        fs.writeFileSync(path.join(process.env.CODEX_HOME, "pid"), String(process.pid));
        process.stderr.write(
          "https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_EMoamEEZ73f0CkXaXp7hrann&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=lock_state_123456&originator=codex_cli_rs\\n"
        );
        setInterval(() => {}, 1000);
        `,
        );

        const hostEnv = yield* HostProcess.Environment;
        const authA = yield* makeCodexCliAuth({
          instanceId: ProviderInstanceId.make("codex_a"),
          binaryPath,
          homeLayout: {
            mode: "direct",
            sharedHomePath: homeA,
            effectiveHomePath: homeA,
            continuationKey: `codex:home:${homeA}`,
          },
          processEnv: { PATH: hostEnv.PATH },
          portLock,
          checkPortAvailable: () => Effect.succeed(true),
          onAuthChanged: Ref.update(refreshedA, (n) => n + 1),
        });
        const authB = yield* makeCodexCliAuth({
          instanceId: ProviderInstanceId.make("codex_b"),
          binaryPath,
          homeLayout: {
            mode: "direct",
            sharedHomePath: homeB,
            effectiveHomePath: homeB,
            continuationKey: `codex:home:${homeB}`,
          },
          processEnv: { PATH: hostEnv.PATH },
          portLock,
          checkPortAvailable: () => Effect.succeed(true),
          onAuthChanged: Effect.void,
        });

        const startedA = yield* authA.controller.start(
          "owner",
          Effect.void,
          CODEX_CLI_BROWSER_METHOD_ID,
        );
        yield* authA.controller.subscribe("owner").pipe(
          Stream.filter((s) => s.phase === "waiting"),
          Stream.runHead,
        );

        // Concurrent browser login on instance B is rejected BEFORE stopping B's sessions.
        yield* authB.controller.start(
          "owner-b",
          Ref.update(stoppedB, (n) => n + 1),
          CODEX_CLI_BROWSER_METHOD_ID,
        );
        const failedB = yield* authB.controller.subscribe("owner-b").pipe(
          Stream.filter((s) => s.phase === "failed"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        assert.include(failedB.message ?? "", "1455");
        assert.strictEqual(yield* Ref.get(stoppedB), 0);

        // Cancelling A kills its child process, triggers onAuthChanged, and releases the lock for B.
        yield* authA.controller.cancel("owner", startedA.flowId!);
        assert.isAtLeast(yield* Ref.get(refreshedA), 1);

        const startedB = yield* authB.controller.start(
          "owner-b",
          Effect.void,
          CODEX_CLI_BROWSER_METHOD_ID,
        );
        const waitingB = yield* authB.controller.subscribe("owner-b").pipe(
          Stream.filter((s) => s.phase === "waiting"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        assert.strictEqual(waitingB.interaction?.type, "browser");
        yield* authB.controller.cancel("owner-b", startedB.flowId!);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("supports secondary --device-auth flow and handles missing binary cleanly", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "codex-cli-device-" });
      const authHome = NodePath.join(root, "home");
      const signalFile = NodePath.join(root, "finish");

      const binaryPath = yield* makeFakeCodexScript(
        root,
        `
        import fs from "node:fs";
        process.stdout.write(
          "1. Open this link\\n   \\u001b[94mhttps://auth.openai.com/codex/device\\u001b[0m\\n" +
          "2. Enter code\\n   \\u001b[94mABCD-1234\\u001b[0m\\n"
        );
        const timer = setInterval(() => {
          if (fs.existsSync(${JSON.stringify(signalFile)})) {
            clearInterval(timer);
            process.exit(0);
          }
        }, 20);
        `,
      );

      const hostEnv = yield* HostProcess.Environment;
      const { controller } = yield* makeCodexCliAuth({
        instanceId,
        binaryPath,
        homeLayout: {
          mode: "direct",
          sharedHomePath: authHome,
          effectiveHomePath: authHome,
          continuationKey: `codex:home:${authHome}`,
        },
        processEnv: { PATH: hostEnv.PATH },
        portLock: makeCodexCliPortLock(),
        onAuthChanged: Effect.void,
      });

      yield* controller.start("owner", Effect.void, CODEX_CLI_DEVICE_AUTH_METHOD_ID);
      const waiting = yield* controller.subscribe("owner").pipe(
        Stream.filter((s) => s.phase === "waiting"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.deepStrictEqual(waiting.interaction, {
        type: "deviceCode",
        id: waiting.flowId!,
        url: "https://auth.openai.com/codex/device",
        userCode: "ABCD-1234",
      });

      yield* fs.writeFileString(signalFile, "done");
      const succeeded = yield* controller.subscribe("owner").pipe(
        Stream.filter((s) => s.phase === "succeeded"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.strictEqual(succeeded.phase, "succeeded");

      // Missing binary fails with actionable message.
      const missingAuth = yield* makeCodexCliAuth({
        instanceId,
        binaryPath: NodePath.join(root, "nonexistent-codex-bin"),
        homeLayout: {
          mode: "direct",
          sharedHomePath: authHome,
          effectiveHomePath: authHome,
          continuationKey: `codex:home:${authHome}`,
        },
        processEnv: { PATH: hostEnv.PATH },
        portLock: makeCodexCliPortLock(),
        checkPortAvailable: () => Effect.succeed(true),
        onAuthChanged: Effect.void,
      });
      const done = yield* Deferred.make<string | null>();
      yield* missingAuth.controller.start("owner");
      const failed = yield* missingAuth.controller.subscribe("owner").pipe(
        Stream.filter((s) => s.phase === "failed"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      yield* Deferred.succeed(done, failed.message);
      assert.include(failed.message ?? "", "Binary path");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "force-kills SIGTERM-ignoring CLI on cancel, rejects external port 1455 conflict, and survives RPC disconnect mid-callback",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const hostEnv = yield* HostProcess.Environment;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "codex-cli-edge-" });
        const authHome = NodePath.join(root, "home");
        const portLock = makeCodexCliPortLock();

        // 1. External listener occupying port 1455 fails before spawning.
        const blocked = yield* makeCodexCliAuth({
          instanceId,
          binaryPath: NodePath.join(root, "should-not-spawn"),
          homeLayout: {
            mode: "direct",
            sharedHomePath: authHome,
            effectiveHomePath: authHome,
            continuationKey: `codex:home:${authHome}`,
          },
          processEnv: { PATH: hostEnv.PATH },
          portLock,
          checkPortAvailable: () => Effect.succeed(false),
          onAuthChanged: Effect.void,
        });
        yield* blocked.controller.start("owner");
        const busyState = yield* blocked.controller.subscribe("owner").pipe(
          Stream.filter((s) => s.phase === "failed"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        assert.include(busyState.message ?? "", "1455");

        // 2. Child ignoring SIGTERM is force-killed on cancel and releases the port lock.
        const stubbornBinary = yield* makeFakeCodexScript(
          root,
          `
          process.on("SIGTERM", () => {});
          process.stderr.write(
            "https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_EMoamEEZ73f0CkXaXp7hrann&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=stubborn_state_123&originator=codex_cli_rs\\n"
          );
          setInterval(() => {}, 1000);
          `,
        );
        const stubborn = yield* makeCodexCliAuth({
          instanceId,
          binaryPath: stubbornBinary,
          homeLayout: {
            mode: "direct",
            sharedHomePath: authHome,
            effectiveHomePath: authHome,
            continuationKey: `codex:home:${authHome}`,
          },
          processEnv: { PATH: hostEnv.PATH },
          portLock,
          checkPortAvailable: () => Effect.succeed(true),
          forceKillAfter: "100 millis",
          onAuthChanged: Effect.void,
        });
        const first = yield* stubborn.controller.start("owner");
        yield* stubborn.controller.subscribe("owner").pipe(
          Stream.filter((s) => s.phase === "waiting"),
          Stream.runHead,
        );
        yield* stubborn.controller.cancel("owner", first.flowId!);

        // Re-acquiring immediately proves the child was reaped and the lock released.
        const second = yield* stubborn.controller.start("owner");
        yield* stubborn.controller.subscribe("owner").pipe(
          Stream.filter((s) => s.phase === "waiting"),
          Stream.runHead,
        );
        yield* stubborn.controller.cancel("owner", second.flowId!);

        // 3. RPC disconnect between /auth/callback and /success does not abort the forward.
        const firstHit = yield* Deferred.make<void>();
        const releaseSecond = yield* Deferred.make<void>();
        const slowBinary = yield* makeFakeCodexScript(
          root,
          `
          import http from "node:http";
          const state = "disconnect_state_123";
          const server = http.createServer((req, res) => {
            const url = new URL(req.url, "http://127.0.0.1");
            if (url.pathname === "/auth/callback") {
              const addr = server.address();
              res.writeHead(302, { location: "http://127.0.0.1:" + addr.port + "/success?id_token=tok" });
              res.end();
              return;
            }
            if (url.pathname === "/success") {
              res.writeHead(200).end("ok");
              setTimeout(() => server.close(() => process.exit(0)), 10);
              return;
            }
            res.writeHead(404).end();
          });
          server.listen(0, "127.0.0.1", () => {
            const addr = server.address();
            const redirect = encodeURIComponent("http://127.0.0.1:" + addr.port + "/auth/callback");
            process.stderr.write(
              "https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_EMoamEEZ73f0CkXaXp7hrann&redirect_uri=" + redirect + "&state=" + state + "&originator=codex_cli_rs\\n"
            );
          });
          `,
        );
        const allowedPorts = new Set(Array.from({ length: 64_511 }, (_, idx) => idx + 1_024));
        const disconnectAuth = yield* makeCodexCliAuth({
          instanceId,
          binaryPath: slowBinary,
          homeLayout: {
            mode: "direct",
            sharedHomePath: authHome,
            effectiveHomePath: authHome,
            continuationKey: `codex:home:${authHome}`,
          },
          processEnv: { PATH: hostEnv.PATH },
          portLock,
          checkPortAvailable: () => Effect.succeed(true),
          allowedCallbackPorts: allowedPorts,
          forwardCallback: (id, cb, port) =>
            Deferred.succeed(firstHit, undefined).pipe(
              Effect.andThen(Deferred.await(releaseSecond)),
              Effect.andThen(forwardCodexCallback(id, cb, port)),
            ),
          onAuthChanged: Effect.void,
        });
        yield* disconnectAuth.controller.start("owner");
        const waiting = yield* disconnectAuth.controller.subscribe("owner").pipe(
          Stream.filter((s) => s.phase === "waiting"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        if (waiting.interaction?.type !== "browser") {
          assert.fail("expected browser interaction");
        }
        const redirectUri = new URL(
          new URL(waiting.interaction.url).searchParams.get("redirect_uri")!,
        );
        const rpcFiber = yield* disconnectAuth.controller
          .complete("owner", {
            flowId: waiting.flowId!,
            callbackUrl: `http://localhost:${redirectUri.port}/auth/callback?code=c&state=disconnect_state_123`,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(firstHit);
        // Simulate WebSocket RPC disconnect mid-forward.
        yield* Fiber.interrupt(rpcFiber);
        yield* Deferred.succeed(releaseSecond, undefined);
        const settled = yield* disconnectAuth.controller.subscribe("owner").pipe(
          Stream.filter((s) => s.phase === "succeeded"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        assert.strictEqual(settled.phase, "succeeded");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
