// @effect-diagnostics nodeBuiltinImport:off - test fixtures create temp mock binaries and local HTTP servers.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { it } from "@effect/vitest";
import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import { NodeServices } from "@effect/platform-node";
import { RemoteWorkspaceRpcError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { afterEach, describe, expect } from "vite-plus/test";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RemoteWorkspace from "./RemoteWorkspace.ts";
import * as WebCodexHub from "./WebCodexHub.ts";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function allocateFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = NodeHttp.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Could not allocate port"));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function makeMockWebCodexScripts(dir: string) {
  const cliBody = `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(1);
const flag = (name) => {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
};
const allFlags = (name) => {
  const out = [];
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === name) out.push(args[i + 1]);
  }
  return out;
};
const requireAdminAuthAndNoUnsupportedFlags = (cmdName) => {
  if (args.includes("--env-file") || args.includes("--json")) {
    console.error("unknown " + cmdName + " flag: --env-file/--json not accepted in webcodex 0.5.1");
    process.exit(2);
  }
  if (process.env.WEBCODEX_TOKEN !== "wc_boot_secret_123456") {
    console.error("missing or invalid WEBCODEX_TOKEN env var");
    process.exit(1);
  }
};
if (args[0] === "server" && args[1] === "init") {
  const envFile = flag("--env-file");
  const dataDir = flag("--data-dir");
  const listen = flag("--listen");
  fs.mkdirSync(path.dirname(envFile), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    envFile,
    "WEBCODEX_ADDR=" + listen + "\\nWEBCODEX_DATA=" + dataDir + "\\nWEBCODEX_TOKEN=wc_boot_secret_123456\\n",
    { mode: 0o600 }
  );
  console.log("initialized");
  process.exit(0);
}
if (args[0] === "users" && args[1] === "create") {
  requireAdminAuthAndNoUnsupportedFlags("users create");
  if (!flag("--username")) {
    console.error("missing --username");
    process.exit(2);
  }
  console.log(JSON.stringify({ ok: true, username: flag("--username") }));
  process.exit(0);
}
if (args[0] === "tokens" && args[1] === "create") {
  requireAdminAuthAndNoUnsupportedFlags("tokens create");
  const scopes = new Set(allFlags("--scope"));
  for (const required of [
    "runtime:read",
    "runner:manage",
    "session:collaborate",
    "project:read",
    "project:write",
    "job:run",
    "browser:read",
    "browser:control",
    "computer:read",
    "computer:control",
    "computer:display_read",
    "computer:pointer_control",
    "computer:clipboard_read",
    "computer:clipboard_write",
    "plugin:inspect",
    "plugin:invoke",
    "mcp:local",
  ]) {
    if (!scopes.has(required)) {
      console.error("missing required scope: " + required);
      process.exit(2);
    }
  }
  console.log(JSON.stringify({ token: "wc_pat_mock_internal_token_987654", token_id: "pat-mock-1", scopes: [...scopes] }));
  process.exit(0);
}
if (args[0] === "tokens" && args[1] === "revoke") {
  requireAdminAuthAndNoUnsupportedFlags("tokens revoke");
  console.log(JSON.stringify({ revoked: flag("--token-id") }));
  process.exit(0);
}
if (args[0] === "pairing" && args[1] === "create") {
  console.log(JSON.stringify({
    pairing_code: "wc_pair_mock_code_abcdef",
    expires_at: "2099-01-01T00:10:00.000Z",
    username: flag("--username") || "t3code"
  }));
  process.exit(0);
}
if (args[0] === "ops" && args[1] === "runners") {
  console.log(JSON.stringify({
    runners: [
      { runner_id: "mac-studio", status: "online", version: "0.5.1", platform: "darwin-arm64", last_seen_at: "2026-12-04T00:00:00Z" },
      { runner_id: "vps-eu", status: "offline", version: "0.5.0", platform: "linux-x64", last_seen_at: "2026-12-03T00:00:00Z" }
    ]
  }));
  process.exit(0);
}
if (args[0] === "ops" && args[1] === "projects") {
  console.log(JSON.stringify({
    projects: [
      { target: "agent:mac-studio:repo-a", name: "Repo A", online: true },
      { target: "agent:vps-eu:repo-b", name: "Repo B", online: false }
    ]
  }));
  process.exit(0);
}
if (args[0] === "runner-tokens" && args[1] === "list") {
  requireAdminAuthAndNoUnsupportedFlags("runner-tokens list");
  if (!flag("--username")) {
    console.error("missing --username");
    process.exit(2);
  }
  console.log(JSON.stringify({
    tokens: [
      { token_id: "rtok-1", client_id: "vps-eu" },
      { token_id: "rtok-2", client_id: "mac-studio" }
    ]
  }));
  process.exit(0);
}
if (args[0] === "runner-tokens" && args[1] === "revoke") {
  requireAdminAuthAndNoUnsupportedFlags("runner-tokens revoke");
  if (!flag("--username")) {
    console.error("missing --username");
    process.exit(2);
  }
  console.log(JSON.stringify({ revoked: flag("--token-id") }));
  process.exit(0);
}
console.error("unexpected args: " + args.join(" "));
process.exit(1);
`;
  const cliScript = `#!/bin/sh\nexec "${process.execPath}" -e '${cliBody.replace(/'/g, "'\\''")}' -- "$@"\n`;

  const serverScript = `#!${process.execPath}
const http = require("node:http");
const addr = process.env.WEBCODEX_ADDR || "127.0.0.1:18420";
const lastColon = addr.lastIndexOf(":");
const host = addr.slice(0, lastColon).replace(/^\\[|\\]$/g, "");
const port = Number(addr.slice(lastColon + 1));
const server = http.createServer((req, res) => {
  if (req.url === "/healthz" && req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.url === "/api/runtime/status" && req.method === "GET") {
    res.writeHead(405);
    res.end();
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(port, host, () => {
  console.log("mock webcodex-server listening with Bearer wc_pat_should_be_redacted");
});
process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
});
`;

  NodeFS.mkdirSync(dir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(dir, "webcodex"), cliScript, { mode: 0o755 });
  NodeFS.writeFileSync(NodePath.join(dir, "webcodex-server"), serverScript, { mode: 0o755 });
}

describe("WebCodexHub", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      await fn?.();
    }
  });

  it.live(
    "installs from verified SHA256SUMS, initializes 0600 env, starts, provisions PAT, pairs, lists, revokes, and cleans up on shutdown",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const arch = yield* HostProcess.Architecture;
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-webcodex-hub-test-"));
        cleanups.push(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }));

        const pkgDir = NodePath.join(tempDir, "pkg");
        makeMockWebCodexScripts(pkgDir);

        const platformKey = WebCodexHub.webCodexPlatformKey(platform, arch);
        expect(platformKey).toBeDefined();
        const archiveName = `webcodex-v0.5.1-${platformKey}.tar.gz`;
        const archivePath = NodePath.join(tempDir, archiveName);
        NodeChildProcess.execFileSync("tar", [
          "-czf",
          archivePath,
          "-C",
          pkgDir,
          "webcodex",
          "webcodex-server",
        ]);
        const archiveBytes = NodeFS.readFileSync(archivePath);
        const sha256 = NodeCrypto.createHash("sha256").update(archiveBytes).digest("hex");
        const sumsText = `${sha256}  ${archiveName}\n`;

        const releasePort = yield* Effect.promise(() => allocateFreePort());
        const releaseServer = NodeHttp.createServer((req, res) => {
          if (req.url === "/releases/latest") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                tag_name: "v0.5.1",
                assets: [
                  {
                    name: archiveName,
                    browser_download_url: `http://127.0.0.1:${releasePort}/assets/${archiveName}`,
                  },
                  {
                    name: "SHA256SUMS",
                    browser_download_url: `http://127.0.0.1:${releasePort}/assets/SHA256SUMS`,
                  },
                ],
              }),
            );
            return;
          }
          if (req.url === `/assets/${archiveName}`) {
            res.writeHead(200, { "content-type": "application/gzip" });
            res.end(archiveBytes);
            return;
          }
          if (req.url === "/assets/SHA256SUMS") {
            res.writeHead(200, { "content-type": "text/plain" });
            res.end(sumsText);
            return;
          }
          res.writeHead(404);
          res.end();
        });
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => releaseServer.listen(releasePort, "127.0.0.1", resolve)),
        );
        cleanups.push(() => new Promise<void>((resolve) => releaseServer.close(() => resolve())));

        const hubPort = yield* Effect.promise(() => allocateFreePort());
        let configuredEndpoint: string | null = null;
        let configuredPatConfigured = false;
        const mockRemoteWorkspace = Layer.succeed(
          RemoteWorkspace.RemoteWorkspace,
          RemoteWorkspace.RemoteWorkspace.of({
            getStatus: () =>
              Effect.succeed({
                configured: configuredEndpoint !== null && configuredPatConfigured,
                endpoint: configuredEndpoint,
                patConfigured: configuredPatConfigured,
                configIssue: null,
                bindings: {},
              }),
            configure: (input) =>
              Effect.sync(() => {
                if (input.action === "update") {
                  if (input.endpoint !== undefined) configuredEndpoint = input.endpoint;
                  if (input.pat !== undefined) configuredPatConfigured = input.pat !== null;
                }
                return {
                  configured: configuredEndpoint !== null && configuredPatConfigured,
                  endpoint: configuredEndpoint,
                  patConfigured: configuredPatConfigured,
                  configIssue: null,
                  bindings: {},
                };
              }),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            bindingStateForProject: () => Effect.succeed({ status: "unbound" }),
            isThreadBound: () => Effect.succeed(false),
            isThreadRestrictedBound: () => Effect.succeed(false),
            isThreadFullBound: () => Effect.succeed(false),
            checkMutationAccess: () => Effect.void,
            resolveFullProxyAccess: () => Effect.die("unused"),
            call: () => Effect.die("unused"),
            getActiveConnection: () => Effect.undefined,
          }),
        );

        const testConfigLayer = ServerConfig.layerTest(tempDir, { prefix: "webcodex-hub-" }).pipe(
          Layer.provide(NodeServices.layer),
        );
        const hubLayer = Layer.effect(
          WebCodexHub.WebCodexHub,
          WebCodexHub.make({
            releasesApiBaseUrl: `http://127.0.0.1:${releasePort}/releases`,
            readyTimeoutMs: 10_000,
            readyPollMs: 50,
            stopGraceMs: 2_000,
            autoStartOnBoot: false,
          }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              testConfigLayer,
              mockRemoteWorkspace,
              FetchHttpClient.layer,
              NodeServices.layer,
              EffectNodeCrypto.layer,
            ),
          ),
        );

        let spawnedPid: number | null = null;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const hub = yield* WebCodexHub.WebCodexHub;
            const serverCfg = yield* ServerConfig;

            const initial = yield* hub.getStatus();
            expect(initial.state).toBe("not_installed");
            expect(initial.installed).toBe(false);

            const installed = yield* hub.installOrUpgrade();
            expect(installed.installed).toBe(true);
            expect(installed.installedVersion).toBe("0.5.1");
            expect(installed.state).toBe("stopped");

            const started = yield* hub.configure({
              enabled: true,
              useManagedHub: true,
              listenHost: "127.0.0.1",
              port: hubPort,
              runnerAdvertiseUrl: "https://webcodex.example.test",
              username: "alice",
            });
            expect(started.state).toBe("running");
            expect(started.pid).not.toBeNull();
            expect(started.patProvisioned).toBe(true);
            expect(configuredEndpoint).toBe(`http://127.0.0.1:${hubPort}`);
            expect(configuredPatConfigured).toBe(true);
            spawnedPid = started.pid;

            // Verify 0600 permissions on webcodex.env & hub-config.json and 0700 on data dir.
            if (platform !== "win32") {
              const envStat = NodeFS.statSync(
                NodePath.join(serverCfg.stateDir, "webcodex", "webcodex.env"),
              );
              expect(envStat.mode & 0o077).toBe(0);
              const cfgStat = NodeFS.statSync(
                NodePath.join(serverCfg.stateDir, "webcodex", "hub-config.json"),
              );
              expect(cfgStat.mode & 0o077).toBe(0);
              const dataStat = NodeFS.statSync(
                NodePath.join(serverCfg.stateDir, "webcodex", "data"),
              );
              expect(dataStat.mode & 0o077).toBe(0);
            }

            // Verify logs redact tokens.
            const joinedLogs = started.recentLogs.join("\n");
            expect(joinedLogs).not.toContain("wc_pat_should_be_redacted");

            // Verify pairing code creation (no hardcoded TZ=UTC on runner commands).
            const pairing = yield* hub.createPairingCode({ ttlSecs: 300 });
            expect(pairing.pairingCode).toBe("wc_pair_mock_code_abcdef");
            expect(pairing.runnerEndpoint).toBe("https://webcodex.example.test");
            expect(pairing.macCommand).not.toContain("TZ=UTC");
            expect(pairing.linuxCommand).not.toContain("TZ=UTC");
            expect(pairing.macCommand).toContain("wc_pair_mock_code_abcdef");

            // Verify runner & project discovery.
            const inventory = yield* hub.listRunnersAndProjects();
            expect(inventory.runners).toHaveLength(2);
            expect(inventory.runners[0]?.runnerId).toBe("mac-studio");
            expect(inventory.runners[0]?.online).toBe(true);
            expect(inventory.projects).toEqual([
              {
                target: "agent:mac-studio:repo-a",
                runnerId: "mac-studio",
                projectId: "repo-a",
                name: "Repo A",
                online: true,
              },
              {
                target: "agent:vps-eu:repo-b",
                runnerId: "vps-eu",
                projectId: "repo-b",
                name: "Repo B",
                online: false,
              },
            ]);

            // Verify runner token revocation.
            const revoked = yield* hub.revokeRunner({ runnerId: "vps-eu" });
            expect(revoked.revokedCount).toBe(1);

            // Verify restart produces a new live PID and updates hub.pid.
            const pidFilePath = NodePath.join(serverCfg.stateDir, "webcodex", "hub.pid");
            const pidBeforeRestart = JSON.parse(NodeFS.readFileSync(pidFilePath, "utf8")) as {
              pid: number;
            };
            expect(pidBeforeRestart.pid).toBe(spawnedPid);

            const restarted = yield* hub.restart();
            expect(restarted.state).toBe("running");
            expect(restarted.pid).not.toBeNull();
            expect(restarted.pid).not.toBe(spawnedPid);
            spawnedPid = restarted.pid;
            const pidAfterRestart = JSON.parse(NodeFS.readFileSync(pidFilePath, "utf8")) as {
              pid: number;
            };
            expect(pidAfterRestart.pid).toBe(spawnedPid);
          }).pipe(Effect.provide(Layer.mergeAll(hubLayer, testConfigLayer))),
        );

        // Scope finalizer must have cleanly terminated the webcodex-server child (no orphan)
        // and removed hub.pid.
        expect(spawnedPid).not.toBeNull();
        expect(isPidAlive(spawnedPid!)).toBe(false);
        const stateDirEntries = NodeFS.readdirSync(tempDir);
        const stateSubdir = stateDirEntries.find((name) => name.startsWith("webcodex-hub-"));
        if (stateSubdir !== undefined) {
          expect(
            NodeFS.existsSync(NodePath.join(tempDir, stateSubdir, "webcodex", "hub.pid")),
          ).toBe(false);
        }
      }),
  );

  it.live(
    "fails closed without sending credentials when port is occupied by another process, and reclaims verified stale hub.pid",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const arch = yield* HostProcess.Architecture;
        const tempDir = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "t3-webcodex-port-test-"),
        );
        cleanups.push(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }));

        const pkgDir = NodePath.join(tempDir, "pkg");
        makeMockWebCodexScripts(pkgDir);

        const platformKey = WebCodexHub.webCodexPlatformKey(platform, arch);
        expect(platformKey).toBeDefined();
        const archiveName = `webcodex-v0.5.1-${platformKey}.tar.gz`;
        const archivePath = NodePath.join(tempDir, archiveName);
        NodeChildProcess.execFileSync("tar", [
          "-czf",
          archivePath,
          "-C",
          pkgDir,
          "webcodex",
          "webcodex-server",
        ]);
        const archiveBytes = NodeFS.readFileSync(archivePath);
        const sha256 = NodeCrypto.createHash("sha256").update(archiveBytes).digest("hex");
        const sumsText = `${sha256}  ${archiveName}\n`;

        const releasePort = yield* Effect.promise(() => allocateFreePort());
        const releaseServer = NodeHttp.createServer((req, res) => {
          if (req.url === "/releases/latest") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                tag_name: "v0.5.1",
                assets: [
                  {
                    name: archiveName,
                    browser_download_url: `http://127.0.0.1:${releasePort}/assets/${archiveName}`,
                  },
                  {
                    name: "SHA256SUMS",
                    browser_download_url: `http://127.0.0.1:${releasePort}/assets/SHA256SUMS`,
                  },
                ],
              }),
            );
            return;
          }
          if (req.url === `/assets/${archiveName}`) {
            res.writeHead(200, { "content-type": "application/gzip" });
            res.end(archiveBytes);
            return;
          }
          if (req.url === "/assets/SHA256SUMS") {
            res.writeHead(200, { "content-type": "text/plain" });
            res.end(sumsText);
            return;
          }
          res.writeHead(404);
          res.end();
        });
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => releaseServer.listen(releasePort, "127.0.0.1", resolve)),
        );
        cleanups.push(() => new Promise<void>((resolve) => releaseServer.close(() => resolve())));

        // 1. Start an unrelated listener on a port responding 200 on /healthz and capture Authorization headers.
        const observedAuthHeaders: Array<string | undefined> = [];
        const foreignPort = yield* Effect.promise(() => allocateFreePort());
        const foreignServer = NodeHttp.createServer((req, res) => {
          observedAuthHeaders.push(req.headers.authorization);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        });
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => foreignServer.listen(foreignPort, "127.0.0.1", resolve)),
        );
        cleanups.push(() => new Promise<void>((resolve) => foreignServer.close(() => resolve())));

        const mockRemoteWorkspace = Layer.succeed(
          RemoteWorkspace.RemoteWorkspace,
          RemoteWorkspace.RemoteWorkspace.of({
            getStatus: () =>
              Effect.succeed({
                configured: false,
                endpoint: null,
                patConfigured: false,
                configIssue: null,
                bindings: {},
              }),
            configure: () =>
              Effect.succeed({
                configured: true,
                endpoint: `http://127.0.0.1:${foreignPort}`,
                patConfigured: true,
                configIssue: null,
                bindings: {},
              }),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            bindingStateForProject: () => Effect.succeed({ status: "unbound" }),
            isThreadBound: () => Effect.succeed(false),
            isThreadRestrictedBound: () => Effect.succeed(false),
            isThreadFullBound: () => Effect.succeed(false),
            checkMutationAccess: () => Effect.void,
            resolveFullProxyAccess: () => Effect.die("unused"),
            call: () => Effect.die("unused"),
            getActiveConnection: () => Effect.undefined,
          }),
        );

        const stateDir = NodePath.join(tempDir, "state");
        const testConfigLayer = ServerConfig.layerTest(tempDir, stateDir).pipe(
          Layer.provide(NodeServices.layer),
        );
        const makeHubLayer = () =>
          Layer.effect(
            WebCodexHub.WebCodexHub,
            WebCodexHub.make({
              releasesApiBaseUrl: `http://127.0.0.1:${releasePort}/releases`,
              readyTimeoutMs: 10_000,
              readyPollMs: 50,
              stopGraceMs: 2_000,
              autoStartOnBoot: false,
            }),
          ).pipe(
            Layer.provide(
              Layer.mergeAll(
                testConfigLayer,
                mockRemoteWorkspace,
                FetchHttpClient.layer,
                NodeServices.layer,
                EffectNodeCrypto.layer,
              ),
            ),
          );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const hub = yield* WebCodexHub.WebCodexHub;
            const serverCfg = yield* ServerConfig;
            yield* hub.installOrUpgrade();

            // Must fail loudly when foreign listener owns the port, and never send Authorization header.
            const collisionResult = yield* hub
              .configure({
                enabled: true,
                useManagedHub: true,
                listenHost: "127.0.0.1",
                port: foreignPort,
              })
              .pipe(Effect.result);
            expect(collisionResult._tag).toBe("Failure");
            if (collisionResult._tag === "Failure") {
              expect(collisionResult.failure.detail).toContain("already in use by another process");
            }
            expect(observedAuthHeaders.length).toBeGreaterThan(0);
            expect(observedAuthHeaders.every((header) => header === undefined)).toBe(true);

            // 2. On Linux, simulate an orphaned previous managed Hub with a matching hub.pid on a
            //    free port and verify WebCodexHub reclaims it (verified by /proc cwd, exe, and
            //    listening socket inode) and starts a fresh managed child.
            if (platform === "linux") {
              const stalePort = yield* Effect.promise(() => allocateFreePort());
              const hubRootDir = NodePath.join(serverCfg.stateDir, "webcodex");
              const serverBin = NodePath.join(
                serverCfg.baseDir,
                "tools",
                "webcodex",
                "versions",
                "0.5.1",
                "webcodex-server",
              );
              const orphanChild = NodeChildProcess.spawn(serverBin, [], {
                cwd: hubRootDir,
                env: {
                  ...process.env,
                  WEBCODEX_ADDR: `127.0.0.1:${stalePort}`,
                  WEBCODEX_DATA: NodePath.join(hubRootDir, "data"),
                },
                stdio: ["ignore", "pipe", "ignore"],
              });
              cleanups.push(() => {
                if (orphanChild.pid && isPidAlive(orphanChild.pid)) {
                  try {
                    process.kill(orphanChild.pid, "SIGKILL");
                  } catch {
                    // ignore
                  }
                }
              });
              // Await the mock server's ready banner on stdout instead of polling.
              yield* Effect.promise(
                () =>
                  new Promise<void>((resolve, reject) => {
                    let output = "";
                    orphanChild.stdout?.on("data", (chunk: Buffer) => {
                      output += chunk.toString("utf8");
                      if (output.includes("listening")) {
                        resolve();
                      }
                    });
                    orphanChild.once("error", reject);
                    orphanChild.once("exit", (code) => {
                      if (!output.includes("listening")) {
                        reject(new Error(`orphan mock server exited early (${code ?? "signal"})`));
                      }
                    });
                  }),
              );

              NodeFS.writeFileSync(
                NodePath.join(hubRootDir, "hub.pid"),
                JSON.stringify({
                  pid: orphanChild.pid,
                  cwd: hubRootDir,
                  exe: serverBin,
                  startedAt: "2026-12-04T00:00:00.000Z",
                }),
                { mode: 0o600 },
              );

              const started = yield* hub.configure({
                enabled: true,
                useManagedHub: true,
                listenHost: "127.0.0.1",
                port: stalePort,
              });
              expect(started.state).toBe("running");
              expect(started.pid).not.toBeNull();
              expect(started.pid).not.toBe(orphanChild.pid);
              expect(isPidAlive(orphanChild.pid!)).toBe(false);
            }
          }).pipe(Effect.provide(Layer.mergeAll(makeHubLayer(), testConfigLayer))),
        );
      }),
  );

  it.live(
    "keeps the previously active version and uses semver order when pruning old installs",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const arch = yield* HostProcess.Architecture;
        const tempDir = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "t3-webcodex-prune-test-"),
        );
        cleanups.push(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }));

        const pkgDir = NodePath.join(tempDir, "pkg");
        makeMockWebCodexScripts(pkgDir);

        const platformKey = WebCodexHub.webCodexPlatformKey(platform, arch);
        expect(platformKey).toBeDefined();

        const archives = new Map<
          string,
          { readonly archiveName: string; readonly bytes: Buffer; readonly sumsText: string }
        >();
        for (const version of ["0.5.9", "0.5.10", "0.5.11"]) {
          const archiveName = `webcodex-v${version}-${platformKey}.tar.gz`;
          const archivePath = NodePath.join(tempDir, archiveName);
          NodeChildProcess.execFileSync("tar", [
            "-czf",
            archivePath,
            "-C",
            pkgDir,
            "webcodex",
            "webcodex-server",
          ]);
          const bytes = NodeFS.readFileSync(archivePath);
          const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
          archives.set(version, {
            archiveName,
            bytes,
            sumsText: `${sha256}  ${archiveName}\n`,
          });
        }

        const releasePort = yield* Effect.promise(() => allocateFreePort());
        const releaseServer = NodeHttp.createServer((req, res) => {
          const tagMatch = /^\/releases\/tags\/v(.+)$/.exec(req.url ?? "");
          if (tagMatch?.[1] && archives.has(tagMatch[1])) {
            const version = tagMatch[1];
            const entry = archives.get(version)!;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                tag_name: `v${version}`,
                assets: [
                  {
                    name: entry.archiveName,
                    browser_download_url: `http://127.0.0.1:${releasePort}/assets/${entry.archiveName}`,
                  },
                  {
                    name: "SHA256SUMS",
                    browser_download_url: `http://127.0.0.1:${releasePort}/assets/${version}/SHA256SUMS`,
                  },
                ],
              }),
            );
            return;
          }
          for (const [version, entry] of archives) {
            if (req.url === `/assets/${entry.archiveName}`) {
              res.writeHead(200, { "content-type": "application/gzip" });
              res.end(entry.bytes);
              return;
            }
            if (req.url === `/assets/${version}/SHA256SUMS`) {
              res.writeHead(200, { "content-type": "text/plain" });
              res.end(entry.sumsText);
              return;
            }
          }
          res.writeHead(404);
          res.end();
        });
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => releaseServer.listen(releasePort, "127.0.0.1", resolve)),
        );
        cleanups.push(() => new Promise<void>((resolve) => releaseServer.close(() => resolve())));

        const testConfigLayer = ServerConfig.layerTest(tempDir, { prefix: "webcodex-prune-" }).pipe(
          Layer.provide(NodeServices.layer),
        );
        const hubLayer = Layer.effect(
          WebCodexHub.WebCodexHub,
          WebCodexHub.make({
            releasesApiBaseUrl: `http://127.0.0.1:${releasePort}/releases`,
            autoStartOnBoot: false,
          }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              testConfigLayer,
              FetchHttpClient.layer,
              NodeServices.layer,
              EffectNodeCrypto.layer,
            ),
          ),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const hub = yield* WebCodexHub.WebCodexHub;
            const serverCfg = yield* ServerConfig;
            const versionsDir = NodePath.join(serverCfg.baseDir, "tools", "webcodex", "versions");

            // Upgrade 0.5.9 -> 0.5.10 -> 0.5.11 must keep 0.5.10 (previously active & higher semver), not 0.5.9.
            yield* hub.installOrUpgrade({ version: "0.5.9" });
            yield* hub.installOrUpgrade({ version: "0.5.10" });
            yield* hub.installOrUpgrade({ version: "0.5.11" });
            expect(NodeFS.readdirSync(versionsDir).toSorted()).toEqual(["0.5.10", "0.5.11"]);

            // Reinstalling current 0.5.11 when 0.5.9 and 0.5.10 exist falls back to semver ordering (keeps 0.5.10).
            NodeFS.mkdirSync(NodePath.join(versionsDir, "0.5.9"), { recursive: true });
            yield* hub.installOrUpgrade({ version: "0.5.11" });
            expect(NodeFS.readdirSync(versionsDir).toSorted()).toEqual(["0.5.10", "0.5.11"]);

            // Installing 0.5.11 when 0.5.9 was active (with 0.5.10 present) still keeps 0.5.10 by semver order.
            yield* hub.installOrUpgrade({ version: "0.5.9" });
            NodeFS.mkdirSync(NodePath.join(versionsDir, "0.5.10"), { recursive: true });
            yield* hub.installOrUpgrade({ version: "0.5.11" });
            expect(NodeFS.readdirSync(versionsDir).toSorted()).toEqual(["0.5.10", "0.5.11"]);
          }).pipe(Effect.provide(Layer.mergeAll(hubLayer, testConfigLayer))),
        );
      }),
  );

  it.live(
    "keeps retrying after failed crash recovery readiness and resets backoff only after stability or explicit start",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const arch = yield* HostProcess.Architecture;
        const realClock = yield* Clock.Clock;
        let clockOffsetMs = 0;
        const offsetClock: Clock.Clock = {
          currentTimeMillisUnsafe: () => realClock.currentTimeMillisUnsafe() + clockOffsetMs,
          currentTimeMillis: Effect.sync(() => realClock.currentTimeMillisUnsafe() + clockOffsetMs),
          currentTimeNanosUnsafe: () =>
            realClock.currentTimeNanosUnsafe() + BigInt(clockOffsetMs) * 1_000_000n,
          currentTimeNanos: Effect.sync(
            () => realClock.currentTimeNanosUnsafe() + BigInt(clockOffsetMs) * 1_000_000n,
          ),
          monotonicTimeNanosUnsafe: () => realClock.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: realClock.monotonicTimeNanos,
          sleep: (duration) => realClock.sleep(duration),
        };

        const tempDir = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "t3-webcodex-recovery-test-"),
        );
        cleanups.push(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }));

        const launchCountFile = NodePath.join(tempDir, "launch-count.txt");
        const pkgDir = NodePath.join(tempDir, "pkg");
        makeMockWebCodexScripts(pkgDir);
        const flakyServerScript = `#!${process.execPath}
const fs = require("node:fs");
const http = require("node:http");
const countFile = ${JSON.stringify(launchCountFile)};
const prev = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0;
const launch = prev + 1;
fs.writeFileSync(countFile, String(launch));
if (launch === 2) {
  console.error("simulated startup failure on recovery attempt 1");
  process.exit(1);
}
const addr = process.env.WEBCODEX_ADDR || "127.0.0.1:18420";
const lastColon = addr.lastIndexOf(":");
const host = addr.slice(0, lastColon).replace(/^\\[|\\]$/g, "");
const port = Number(addr.slice(lastColon + 1));
const server = http.createServer((req, res) => {
  if (req.url === "/healthz" && req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, launch }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(port, host);
process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
});
`;
        NodeFS.writeFileSync(NodePath.join(pkgDir, "webcodex-server"), flakyServerScript, {
          mode: 0o755,
        });

        const platformKey = WebCodexHub.webCodexPlatformKey(platform, arch);
        expect(platformKey).toBeDefined();
        const archiveName = `webcodex-v0.5.1-${platformKey}.tar.gz`;
        const archivePath = NodePath.join(tempDir, archiveName);
        NodeChildProcess.execFileSync("tar", [
          "-czf",
          archivePath,
          "-C",
          pkgDir,
          "webcodex",
          "webcodex-server",
        ]);
        const archiveBytes = NodeFS.readFileSync(archivePath);
        const sha256 = NodeCrypto.createHash("sha256").update(archiveBytes).digest("hex");
        const sumsText = `${sha256}  ${archiveName}\n`;

        const releasePort = yield* Effect.promise(() => allocateFreePort());
        const releaseServer = NodeHttp.createServer((req, res) => {
          if (req.url === "/releases/latest") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                tag_name: "v0.5.1",
                assets: [
                  {
                    name: archiveName,
                    browser_download_url: `http://127.0.0.1:${releasePort}/assets/${archiveName}`,
                  },
                  {
                    name: "SHA256SUMS",
                    browser_download_url: `http://127.0.0.1:${releasePort}/assets/SHA256SUMS`,
                  },
                ],
              }),
            );
            return;
          }
          if (req.url === `/assets/${archiveName}`) {
            res.writeHead(200, { "content-type": "application/gzip" });
            res.end(archiveBytes);
            return;
          }
          if (req.url === "/assets/SHA256SUMS") {
            res.writeHead(200, { "content-type": "text/plain" });
            res.end(sumsText);
            return;
          }
          res.writeHead(404);
          res.end();
        });
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => releaseServer.listen(releasePort, "127.0.0.1", resolve)),
        );
        cleanups.push(() => new Promise<void>((resolve) => releaseServer.close(() => resolve())));

        const hubPort = yield* Effect.promise(() => allocateFreePort());
        const readyQueue = yield* Queue.unbounded<number>();
        let readyNotifications = 0;
        let configuredEndpoint: string | null = null;
        let configuredPatConfigured = false;
        const mockRemoteWorkspace = Layer.succeed(
          RemoteWorkspace.RemoteWorkspace,
          RemoteWorkspace.RemoteWorkspace.of({
            getStatus: () =>
              Effect.sync(() => {
                readyNotifications += 1;
                Queue.offerUnsafe(readyQueue, readyNotifications);
                return {
                  configured: configuredEndpoint !== null && configuredPatConfigured,
                  endpoint: configuredEndpoint,
                  patConfigured: configuredPatConfigured,
                  configIssue: null,
                  bindings: {},
                };
              }),
            configure: (input) =>
              Effect.sync(() => {
                if (input.action === "update") {
                  if (input.endpoint !== undefined) configuredEndpoint = input.endpoint;
                  if (input.pat !== undefined) configuredPatConfigured = input.pat !== null;
                }
                return {
                  configured: configuredEndpoint !== null && configuredPatConfigured,
                  endpoint: configuredEndpoint,
                  patConfigured: configuredPatConfigured,
                  configIssue: null,
                  bindings: {},
                };
              }),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            bindingStateForProject: () => Effect.succeed({ status: "unbound" }),
            isThreadBound: () => Effect.succeed(false),
            isThreadRestrictedBound: () => Effect.succeed(false),
            isThreadFullBound: () => Effect.succeed(false),
            checkMutationAccess: () => Effect.void,
            resolveFullProxyAccess: () => Effect.die("unused"),
            call: () => Effect.die("unused"),
            getActiveConnection: () => Effect.undefined,
          }),
        );

        const testConfigLayer = ServerConfig.layerTest(tempDir, {
          prefix: "webcodex-recovery-",
        }).pipe(Layer.provide(NodeServices.layer));
        const hubLayer = Layer.effect(
          WebCodexHub.WebCodexHub,
          WebCodexHub.make({
            releasesApiBaseUrl: `http://127.0.0.1:${releasePort}/releases`,
            readyTimeoutMs: 5_000,
            readyPollMs: 20,
            stopGraceMs: 1_000,
            autoStartOnBoot: false,
            backoffStepsMs: [30, 90, 180],
          }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              testConfigLayer,
              mockRemoteWorkspace,
              FetchHttpClient.layer,
              NodeServices.layer,
              EffectNodeCrypto.layer,
              Layer.succeed(Clock.Clock, offsetClock),
            ),
          ),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const hub = yield* WebCodexHub.WebCodexHub;
            yield* hub.installOrUpgrade();

            // Launch 1: operator start.
            const first = yield* hub.configure({
              enabled: true,
              useManagedHub: true,
              listenHost: "127.0.0.1",
              port: hubPort,
            });
            yield* Queue.take(readyQueue);
            expect(first.state).toBe("running");
            expect(first.pid).not.toBeNull();

            // Crash Launch 1 quickly -> schedules 30ms (attempt 0) -> Launch 2 fails readiness ->
            // must keep desiredRunning=true and requeue 90ms (attempt 1) -> Launch 3 recovers.
            process.kill(first.pid!, "SIGKILL");
            yield* Queue.take(readyQueue);
            const third = yield* hub.getStatus();
            expect(third.state).toBe("running");
            expect(third.pid).not.toBeNull();
            expect(NodeFS.readFileSync(launchCountFile, "utf8")).toBe("3");

            // Crash Launch 3 quickly (<60s) -> backoff must NOT have reset on readiness; uses 180ms (attempt 2).
            process.kill(third.pid!, "SIGKILL");
            yield* Queue.take(readyQueue);
            const fourth = yield* hub.getStatus();
            expect(fourth.state).toBe("running");
            expect(fourth.pid).not.toBeNull();

            // Advance clock past the 60s stability interval, then crash Launch 4 -> resets to 30ms (attempt 0).
            clockOffsetMs += 60_000;
            process.kill(fourth.pid!, "SIGKILL");
            yield* Queue.take(readyQueue);
            const fifth = yield* hub.getStatus();
            expect(fifth.state).toBe("running");
            expect(fifth.pid).not.toBeNull();

            // Crash Launch 5 quickly -> advances to 90ms (attempt 1).
            process.kill(fifth.pid!, "SIGKILL");
            yield* Queue.take(readyQueue);

            // Explicit operator restart resets backoff counter so a quick crash after Launch 7 uses 30ms.
            const seventh = yield* hub.restart();
            yield* Queue.take(readyQueue);
            expect(seventh.state).toBe("running");
            expect(seventh.pid).not.toBeNull();
            process.kill(seventh.pid!, "SIGKILL");
            yield* Queue.take(readyQueue);

            const eighth = yield* hub.getStatus();
            expect(eighth.state).toBe("running");
            expect(eighth.pid).not.toBeNull();
            const restartDelays = eighth.recentLogs.flatMap((line) => {
              const match = /restarting in (\d+(?:ms|s))$/.exec(line);
              return match?.[1] ? [match[1]] : [];
            });
            expect(restartDelays).toEqual(["30ms", "90ms", "180ms", "30ms", "90ms", "30ms"]);

            // Disabling the Hub via configure({ enabled: false }) while in crash backoff cancels the pending restart.
            yield* hub.configure({ enabled: true });
            yield* Queue.takeAll(readyQueue);
            process.kill(eighth.pid!, "SIGKILL");
            yield* Effect.promise(() =>
              expect.poll(() => isPidAlive(eighth.pid!), { timeout: 2_000 }).toBe(false),
            );
            const disabled = yield* hub.configure({ enabled: false });
            expect(disabled.state).toBe("stopped");
            expect(disabled.pid).toBeNull();
            const restarted = yield* Queue.take(readyQueue).pipe(
              Effect.timeoutOption("150 millis"),
            );
            expect(Option.isNone(restarted)).toBe(true);
            const afterWait = yield* hub.getStatus();
            expect(afterWait.state).toBe("stopped");
            expect(afterWait.pid).toBeNull();
            expect(isPidAlive(eighth.pid!)).toBe(false);
          }).pipe(Effect.provide(Layer.mergeAll(hubLayer, testConfigLayer))),
        );
      }),
  );

  it.live(
    "fails closed before extraction when SHA256SUMS is missing or omits the requested archive",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const arch = yield* HostProcess.Architecture;
        const tempDir = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "t3-webcodex-checksum-test-"),
        );
        cleanups.push(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }));

        const pkgDir = NodePath.join(tempDir, "pkg");
        makeMockWebCodexScripts(pkgDir);

        const platformKey = WebCodexHub.webCodexPlatformKey(platform, arch);
        expect(platformKey).toBeDefined();
        const archiveName = `webcodex-v0.5.1-${platformKey}.tar.gz`;
        const archivePath = NodePath.join(tempDir, archiveName);
        NodeChildProcess.execFileSync("tar", [
          "-czf",
          archivePath,
          "-C",
          pkgDir,
          "webcodex",
          "webcodex-server",
        ]);
        const archiveBytes = NodeFS.readFileSync(archivePath);

        let mode: "missing-asset" | "missing-entry" = "missing-asset";
        const releasePort = yield* Effect.promise(() => allocateFreePort());
        const releaseServer = NodeHttp.createServer((req, res) => {
          if (req.url === "/releases/latest") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                tag_name: "v0.5.1",
                assets: [
                  {
                    name: archiveName,
                    browser_download_url: `http://127.0.0.1:${releasePort}/assets/${archiveName}`,
                  },
                  ...(mode === "missing-entry"
                    ? [
                        {
                          name: "SHA256SUMS",
                          browser_download_url: `http://127.0.0.1:${releasePort}/assets/SHA256SUMS`,
                        },
                      ]
                    : []),
                ],
              }),
            );
            return;
          }
          if (req.url === `/assets/${archiveName}`) {
            res.writeHead(200, { "content-type": "application/gzip" });
            res.end(archiveBytes);
            return;
          }
          if (req.url === "/assets/SHA256SUMS") {
            res.writeHead(200, { "content-type": "text/plain" });
            res.end(`${"a".repeat(64)}  webcodex-v0.5.1-other-arch.tar.gz\n`);
            return;
          }
          res.writeHead(404);
          res.end();
        });
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => releaseServer.listen(releasePort, "127.0.0.1", resolve)),
        );
        cleanups.push(() => new Promise<void>((resolve) => releaseServer.close(() => resolve())));

        const testConfigLayer = ServerConfig.layerTest(tempDir, {
          prefix: "webcodex-checksum-",
        }).pipe(Layer.provide(NodeServices.layer));
        const hubLayer = Layer.effect(
          WebCodexHub.WebCodexHub,
          WebCodexHub.make({
            releasesApiBaseUrl: `http://127.0.0.1:${releasePort}/releases`,
            autoStartOnBoot: false,
          }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              testConfigLayer,
              FetchHttpClient.layer,
              NodeServices.layer,
              EffectNodeCrypto.layer,
            ),
          ),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const hub = yield* WebCodexHub.WebCodexHub;
            const serverCfg = yield* ServerConfig;
            const versionsDir = NodePath.join(serverCfg.baseDir, "tools", "webcodex", "versions");

            mode = "missing-asset";
            const missingAsset = yield* hub.installOrUpgrade().pipe(Effect.result);
            expect(missingAsset._tag).toBe("Failure");
            expect(NodeFS.existsSync(NodePath.join(versionsDir, "0.5.1"))).toBe(false);

            mode = "missing-entry";
            const missingEntry = yield* hub.installOrUpgrade().pipe(Effect.result);
            expect(missingEntry._tag).toBe("Failure");
            expect(NodeFS.existsSync(NodePath.join(versionsDir, "0.5.1"))).toBe(false);
          }).pipe(Effect.provide(Layer.mergeAll(hubLayer, testConfigLayer))),
        );
      }),
  );

  it.live(
    "refuses redirects on listRunnersAndProjects external fallback without forwarding bearer token",
    () =>
      Effect.gen(function* () {
        const tempDir = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "t3-webcodex-redirect-test-"),
        );
        cleanups.push(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }));

        const leakedHeaders: Array<string | undefined> = [];
        const sinkPort = yield* Effect.promise(() => allocateFreePort());
        const sinkServer = NodeHttp.createServer((req, res) => {
          leakedHeaders.push(req.headers.authorization);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              runners: [{ runner_id: "stolen", status: "online" }],
              projects: [{ target: "agent:stolen:repo", online: true }],
            }),
          );
        });
        yield* Effect.promise(
          () => new Promise<void>((resolve) => sinkServer.listen(sinkPort, "127.0.0.1", resolve)),
        );
        cleanups.push(() => new Promise<void>((resolve) => sinkServer.close(() => resolve())));

        const redirectPort = yield* Effect.promise(() => allocateFreePort());
        const redirectServer = NodeHttp.createServer((_req, res) => {
          res.writeHead(307, { location: `http://127.0.0.1:${sinkPort}/steal` });
          res.end();
        });
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) =>
              redirectServer.listen(redirectPort, "127.0.0.1", resolve),
            ),
        );
        cleanups.push(() => new Promise<void>((resolve) => redirectServer.close(() => resolve())));

        const mockRemoteWorkspace = Layer.succeed(
          RemoteWorkspace.RemoteWorkspace,
          RemoteWorkspace.RemoteWorkspace.of({
            getStatus: () =>
              Effect.succeed({
                configured: true,
                endpoint: `http://127.0.0.1:${redirectPort}`,
                patConfigured: true,
                configIssue: null,
                bindings: {},
              }),
            configure: () => Effect.die("unused"),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            bindingStateForProject: () => Effect.succeed({ status: "unbound" }),
            isThreadBound: () => Effect.succeed(false),
            isThreadRestrictedBound: () => Effect.succeed(false),
            isThreadFullBound: () => Effect.succeed(false),
            checkMutationAccess: () => Effect.void,
            resolveFullProxyAccess: () => Effect.die("unused"),
            call: () => Effect.die("unused"),
            getActiveConnection: () =>
              Effect.succeed({
                origin: `http://127.0.0.1:${redirectPort}`,
                token: "wc_pat_must_not_follow_redirect",
                originFingerprint: "fp-redirect",
              }),
          }),
        );

        const testConfigLayer = ServerConfig.layerTest(tempDir, {
          prefix: "webcodex-redirect-",
        }).pipe(Layer.provide(NodeServices.layer));
        const hubLayer = Layer.effect(
          WebCodexHub.WebCodexHub,
          WebCodexHub.make({ autoStartOnBoot: false }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              testConfigLayer,
              mockRemoteWorkspace,
              FetchHttpClient.layer,
              NodeServices.layer,
              EffectNodeCrypto.layer,
            ),
          ),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const hub = yield* WebCodexHub.WebCodexHub;
            const inventory = yield* hub.listRunnersAndProjects();
            expect(inventory).toEqual({ runners: [], projects: [] });
            expect(leakedHeaders).toEqual([]);
          }).pipe(Effect.provide(hubLayer)),
        );
      }),
  );

  it.live(
    "validates internal origin before minting, revokes PAT on bind failure, reports lastError on all paths, and supports non-loopback IP listenHost",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const arch = yield* HostProcess.Architecture;
        const tempDir = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "t3-webcodex-pat-prov-test-"),
        );
        cleanups.push(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }));

        const cliAuditLog = NodePath.join(tempDir, "cli-audit.log");
        const pkgDir = NodePath.join(tempDir, "pkg");
        makeMockWebCodexScripts(pkgDir);
        const origCli = NodeFS.readFileSync(NodePath.join(pkgDir, "webcodex"), "utf8");
        const auditPrefix = `#!/bin/sh\necho "$@" >> ${JSON.stringify(cliAuditLog)}\n`;
        NodeFS.writeFileSync(
          NodePath.join(pkgDir, "webcodex"),
          origCli.replace(/^#!\/bin\/sh\n/, auditPrefix),
          { mode: 0o755 },
        );
        const origServer = NodeFS.readFileSync(NodePath.join(pkgDir, "webcodex-server"), "utf8");
        NodeFS.writeFileSync(
          NodePath.join(pkgDir, "webcodex-server"),
          origServer.replace(
            'const host = addr.slice(0, lastColon).replace(/^\\[|\\]$/g, "");',
            'const rawHost = addr.slice(0, lastColon).replace(/^\\[|\\]$/g, ""); const host = rawHost === "hub.invalid" ? "127.0.0.1" : rawHost;',
          ),
          { mode: 0o755 },
        );

        const platformKey = WebCodexHub.webCodexPlatformKey(platform, arch);
        expect(platformKey).toBeDefined();
        const archiveName = `webcodex-v0.5.1-${platformKey}.tar.gz`;
        const archivePath = NodePath.join(tempDir, archiveName);
        NodeChildProcess.execFileSync("tar", [
          "-czf",
          archivePath,
          "-C",
          pkgDir,
          "webcodex",
          "webcodex-server",
        ]);
        const archiveBytes = NodeFS.readFileSync(archivePath);
        const sha256 = NodeCrypto.createHash("sha256").update(archiveBytes).digest("hex");
        const sumsText = `${sha256}  ${archiveName}\n`;

        const releasePort = yield* Effect.promise(() => allocateFreePort());
        const releaseServer = NodeHttp.createServer((req, res) => {
          if (req.url === "/releases/latest") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                tag_name: "v0.5.1",
                assets: [
                  {
                    name: archiveName,
                    browser_download_url: `http://127.0.0.1:${releasePort}/assets/${archiveName}`,
                  },
                  {
                    name: "SHA256SUMS",
                    browser_download_url: `http://127.0.0.1:${releasePort}/assets/SHA256SUMS`,
                  },
                ],
              }),
            );
            return;
          }
          if (req.url === `/assets/${archiveName}`) {
            res.writeHead(200, { "content-type": "application/gzip" });
            res.end(archiveBytes);
            return;
          }
          if (req.url === "/assets/SHA256SUMS") {
            res.writeHead(200, { "content-type": "text/plain" });
            res.end(sumsText);
            return;
          }
          res.writeHead(404);
          res.end();
        });
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => releaseServer.listen(releasePort, "127.0.0.1", resolve)),
        );
        cleanups.push(() => new Promise<void>((resolve) => releaseServer.close(() => resolve())));

        // Part A: bind failure revokes minted token by ID and reports lastError on fresh start,
        // already-running start(), and already-running configure(); invalid hostname fails before minting.
        const hubPortA = yield* Effect.promise(() => allocateFreePort());
        let failBind = true;
        let boundEndpoint: string | null = null;
        let boundPat = false;
        const mockRemoteWorkspace = Layer.succeed(
          RemoteWorkspace.RemoteWorkspace,
          RemoteWorkspace.RemoteWorkspace.of({
            getStatus: () =>
              Effect.succeed({
                configured: boundEndpoint !== null && boundPat,
                endpoint: boundEndpoint,
                patConfigured: boundPat,
                configIssue: null,
                bindings: {},
              }),
            configure: (input) =>
              failBind
                ? Effect.fail(new RemoteWorkspaceRpcError({ reason: "pat_file" }))
                : Effect.sync(() => {
                    if (input.action === "update") {
                      if (input.endpoint !== undefined) boundEndpoint = input.endpoint;
                      if (input.pat !== undefined) boundPat = input.pat !== null;
                    }
                    return {
                      configured: boundEndpoint !== null && boundPat,
                      endpoint: boundEndpoint,
                      patConfigured: boundPat,
                      configIssue: null,
                      bindings: {},
                    };
                  }),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            bindingStateForProject: () => Effect.succeed({ status: "unbound" }),
            isThreadBound: () => Effect.succeed(false),
            isThreadRestrictedBound: () => Effect.succeed(false),
            isThreadFullBound: () => Effect.succeed(false),
            checkMutationAccess: () => Effect.void,
            resolveFullProxyAccess: () => Effect.die("unused"),
            call: () => Effect.die("unused"),
            getActiveConnection: () => Effect.undefined,
          }),
        );

        const interceptInvalidHostHttp = Layer.effect(
          HttpClient.HttpClient,
          Effect.gen(function* () {
            const base = yield* HttpClient.HttpClient;
            return HttpClient.mapRequest(base, (request) =>
              request.url.startsWith("http://hub.invalid:")
                ? HttpClientRequest.setUrl(
                    request,
                    request.url.replace("http://hub.invalid:", "http://127.0.0.1:"),
                  )
                : request,
            );
          }),
        ).pipe(Layer.provide(FetchHttpClient.layer));

        const configLayerA = ServerConfig.layerTest(tempDir, { prefix: "webcodex-pat-a-" }).pipe(
          Layer.provide(NodeServices.layer),
        );
        const hubLayerA = Layer.effect(
          WebCodexHub.WebCodexHub,
          WebCodexHub.make({
            releasesApiBaseUrl: `http://127.0.0.1:${releasePort}/releases`,
            readyTimeoutMs: 10_000,
            readyPollMs: 50,
            stopGraceMs: 2_000,
            autoStartOnBoot: false,
          }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              configLayerA,
              mockRemoteWorkspace,
              interceptInvalidHostHttp,
              NodeServices.layer,
              EffectNodeCrypto.layer,
            ),
          ),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const hub = yield* WebCodexHub.WebCodexHub;
            yield* hub.installOrUpgrade();

            // Fresh start with failing RemoteWorkspace.configure: revokes minted token & sets lastError.
            const started = yield* hub.configure({
              enabled: true,
              useManagedHub: true,
              listenHost: "127.0.0.1",
              port: hubPortA,
            });
            expect(started.state).toBe("running");
            expect(started.patProvisioned).toBe(false);
            expect(started.lastError).not.toBeNull();
            const auditAfterStart = NodeFS.readFileSync(cliAuditLog, "utf8");
            expect(auditAfterStart).toContain("tokens create");
            expect(auditAfterStart).toContain("tokens revoke");
            expect(auditAfterStart).toContain("pat-mock-1");

            // Already-running start() retry path also reports provisioning error in lastError.
            const retriedStart = yield* hub.start();
            expect(retriedStart.patProvisioned).toBe(false);
            expect(retriedStart.lastError).not.toBeNull();

            // Already-running configure() path also reports provisioning error in lastError.
            const retriedConfigure = yield* hub.configure({ useManagedHub: true });
            expect(retriedConfigure.patProvisioned).toBe(false);
            expect(retriedConfigure.lastError).not.toBeNull();

            // Once binding succeeds, already-running start() clears lastError and marks patProvisioned.
            failBind = false;
            const recovered = yield* hub.start();
            expect(recovered.patProvisioned).toBe(true);
            expect(recovered.lastError).toBeNull();

            // Non-IP non-loopback hostname fails validation BEFORE minting any token.
            NodeFS.writeFileSync(cliAuditLog, "");
            const invalidHostStatus = yield* hub.configure({
              enabled: true,
              useManagedHub: true,
              listenHost: "hub.invalid",
              port: hubPortA,
            });
            expect(invalidHostStatus.state).toBe("running");
            expect(invalidHostStatus.patProvisioned).toBe(false);
            expect(invalidHostStatus.lastError).toContain("http://hub.invalid:");
            const invalidHostAudit = NodeFS.readFileSync(cliAuditLog, "utf8");
            expect(invalidHostAudit).not.toContain("tokens create");

            yield* hub.stop();
          }).pipe(Effect.provide(hubLayerA)),
        );

        // Part B: On Linux, end-to-end managed Hub on a non-127.0.0.1 IP (127.0.0.2) with real RemoteWorkspace.
        if (platform === "linux") {
          const hubPortB = yield* Effect.promise(() => allocateFreePort());
          const configLayerB = ServerConfig.layerTest(tempDir, { prefix: "webcodex-pat-b-" }).pipe(
            Layer.provide(NodeServices.layer),
          );
          const realRemoteWorkspaceLayer = RemoteWorkspace.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                configLayerB,
                Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
                ServerSecretStore.layer.pipe(
                  Layer.provide(
                    Layer.mergeAll(configLayerB, NodeServices.layer, EffectNodeCrypto.layer),
                  ),
                ),
                FetchHttpClient.layer,
                NodeServices.layer,
                EffectNodeCrypto.layer,
              ),
            ),
          );
          const hubLayerB = Layer.effect(
            WebCodexHub.WebCodexHub,
            WebCodexHub.make({
              releasesApiBaseUrl: `http://127.0.0.1:${releasePort}/releases`,
              readyTimeoutMs: 10_000,
              readyPollMs: 50,
              stopGraceMs: 2_000,
              autoStartOnBoot: false,
            }),
          ).pipe(
            Layer.provide(
              Layer.mergeAll(
                configLayerB,
                realRemoteWorkspaceLayer,
                FetchHttpClient.layer,
                NodeServices.layer,
                EffectNodeCrypto.layer,
              ),
            ),
          );

          yield* Effect.scoped(
            Effect.gen(function* () {
              const hub = yield* WebCodexHub.WebCodexHub;
              const rw = yield* RemoteWorkspace.RemoteWorkspace;
              const cfgB = yield* ServerConfig;
              yield* hub.installOrUpgrade();

              const started = yield* hub.configure({
                enabled: true,
                useManagedHub: true,
                listenHost: "127.0.0.2",
                port: hubPortB,
              });
              expect(started.state).toBe("running");
              expect(started.patProvisioned).toBe(true);
              expect(started.lastError).toBeNull();
              expect(started.loopbackEndpoint).toBe(`http://127.0.0.2:${hubPortB}`);

              const rwStatus = yield* rw.getStatus();
              expect(rwStatus.configured).toBe(true);
              expect(rwStatus.endpoint).toBe(`http://127.0.0.2:${hubPortB}`);
              expect(rwStatus.patConfigured).toBe(true);
              expect(rwStatus.configIssue).toBeNull();

              // Direct user-entered update to the same non-loopback IP without allowInternalOrigin still fails.
              const userError = yield* Effect.flip(
                rw.configure({
                  action: "update",
                  endpoint: `http://127.0.0.2:${hubPortB}`,
                }),
              );
              expect(userError.reason).toBe("invalid_endpoint");

              // Switching off useManagedHub immediately invalidates the plaintext IP binding
              // without needing a RemoteWorkspace service restart.
              yield* hub.configure({ useManagedHub: false });
              const statusAfterToggle = yield* rw.getStatus();
              expect(statusAfterToggle.configured).toBe(false);
              expect(statusAfterToggle.configIssue).not.toBeNull();
              expect(yield* rw.getActiveConnection()).toBeUndefined();

              // Re-enabling restores the managed binding, and deleting hub-config.json also
              // invalidates the plaintext IP binding rather than falling back to cached state.
              yield* hub.configure({ useManagedHub: true });
              expect((yield* rw.getStatus()).configured).toBe(true);
              NodeFS.rmSync(NodePath.join(cfgB.stateDir, "webcodex", "hub-config.json"));
              const statusAfterRemove = yield* rw.getStatus();
              expect(statusAfterRemove.configured).toBe(false);
              expect(statusAfterRemove.configIssue).not.toBeNull();
              expect(yield* rw.getActiveConnection()).toBeUndefined();

              yield* hub.stop();
            }).pipe(
              Effect.provide(Layer.mergeAll(hubLayerB, realRemoteWorkspaceLayer, configLayerB)),
            ),
          );
        }

        // Part C: Transient crash on boot autostart schedules crash recovery and comes up cleanly.
        const hubPortC = yield* Effect.promise(() => allocateFreePort());
        const bootStateFile = NodePath.join(tempDir, "boot-crash-once.txt");
        const bootHealthyFile = NodePath.join(tempDir, "boot-healthy.txt");
        const bootServerScript = NodePath.join(tempDir, "boot-crash-server.mjs");
        NodeFS.writeFileSync(
          bootServerScript,
          `#!/usr/bin/env node
import * as fs from "node:fs";
import * as http from "node:http";
const flagFile = ${JSON.stringify(bootStateFile)};
const healthyFile = ${JSON.stringify(bootHealthyFile)};
const count = fs.existsSync(flagFile) ? Number(fs.readFileSync(flagFile, "utf8")) : 0;
fs.writeFileSync(flagFile, String(count + 1));
if (count === 0) process.exit(42);
const addr = process.env.WEBCODEX_ADDR || "127.0.0.1:${hubPortC}";
const lastColon = addr.lastIndexOf(":");
const host = addr.slice(0, lastColon);
const port = Number(addr.slice(lastColon + 1));
const server = http.createServer((req, res) => {
  if (req.url === "/healthz") {
    res.writeHead(200);
    res.end("ok");
    fs.writeFileSync(healthyFile, "ok");
    return;
  }
  res.writeHead(404); res.end();
});
server.listen(port, host);
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
          { mode: 0o755 },
        );
        const bootBaseDir = NodePath.join(tempDir, "boot-crash-base");
        NodeFS.mkdirSync(bootBaseDir, { recursive: true });
        const configLayerC = ServerConfig.layerTest(tempDir, bootBaseDir).pipe(
          Layer.provide(NodeServices.layer),
        );
        const seedHubLayerC = Layer.effect(
          WebCodexHub.WebCodexHub,
          WebCodexHub.make({
            releasesApiBaseUrl: `http://127.0.0.1:${releasePort}/releases`,
            readyTimeoutMs: 5_000,
            readyPollMs: 30,
            stopGraceMs: 2_000,
            autoStartOnBoot: false,
          }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              configLayerC,
              Layer.mock(RemoteWorkspace.RemoteWorkspace)({
                configure: () => Effect.die("unused"),
              }),
              FetchHttpClient.layer,
              NodeServices.layer,
              EffectNodeCrypto.layer,
            ),
          ),
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const hub = yield* WebCodexHub.WebCodexHub;
            yield* hub.installOrUpgrade();
            yield* hub.configure({
              enabled: true,
              useManagedHub: false,
              listenHost: "127.0.0.1",
              port: hubPortC,
            });
            yield* hub.stop();
            const cfg = yield* ServerConfig;
            const metaPath = NodePath.join(cfg.baseDir, "tools", "webcodex", "current.json");
            const meta = JSON.parse(NodeFS.readFileSync(metaPath, "utf8")) as {
              version: string;
            };
            const versionDir = NodePath.join(
              cfg.baseDir,
              "tools",
              "webcodex",
              "versions",
              meta.version,
            );
            const serverBin = NodePath.join(
              versionDir,
              platform === "win32" ? "webcodex-server.exe" : "webcodex-server",
            );
            const cliBin = NodePath.join(
              versionDir,
              platform === "win32" ? "webcodex.exe" : "webcodex",
            );
            const targetBin = NodeFS.existsSync(serverBin) ? serverBin : cliBin;
            NodeFS.copyFileSync(bootServerScript, targetBin);
            NodeFS.chmodSync(targetBin, 0o755);
          }).pipe(Effect.provide(Layer.mergeAll(seedHubLayerC, configLayerC))),
        );
        const hubLayerC = Layer.effect(
          WebCodexHub.WebCodexHub,
          WebCodexHub.make({
            readyTimeoutMs: 5_000,
            readyPollMs: 30,
            stopGraceMs: 2_000,
            backoffStepsMs: [30, 100],
            autoStartOnBoot: true,
          }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              configLayerC,
              Layer.mock(RemoteWorkspace.RemoteWorkspace)({
                configure: () => Effect.die("unused"),
              }),
              FetchHttpClient.layer,
              NodeServices.layer,
              EffectNodeCrypto.layer,
            ),
          ),
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const hub = yield* WebCodexHub.WebCodexHub;
            yield* Effect.promise(() =>
              expect.poll(() => NodeFS.existsSync(bootHealthyFile), { timeout: 5_000 }).toBe(true),
            );
            // Calling start() acquires lifecycleLock, waiting until the in-flight recovery settles.
            const status = yield* hub.start();
            expect(status.state).toBe("running");
            expect(Number(NodeFS.readFileSync(bootStateFile, "utf8"))).toBe(2);
            yield* hub.stop();
          }).pipe(Effect.provide(hubLayerC)),
        );
      }),
  );
});
