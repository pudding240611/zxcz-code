// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off - verifies generated remote scripts using real shell and Node processes.
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { DEVICE_HUB_VERSION } from "./DeviceToolchain.ts";
import { quoteRemoteArg, remoteDeviceEnvironment, remoteDeviceScript } from "./sshDeviceScript.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);

const executable = async (file: string, body = "exit 0") => {
  await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
  await NodeFSP.writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
};

const completeSdk = async (sdk: string, adb = "echo Android Debug Bridge") => {
  await executable(NodePath.join(sdk, "platform-tools/adb"), adb);
  await executable(NodePath.join(sdk, "emulator/emulator"));
  await executable(NodePath.join(sdk, "cmdline-tools/latest/bin/avdmanager"));
};

/** Runs the probe through the SSH shell setup, then `after` in that same shell. */
const probeAndroid = (setup: (home: string) => Promise<Record<string, string>>, after = "true") =>
  Effect.promise(async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zxcz-ssh-sdk-"));
    try {
      const env = await setup(home);
      await executable(NodePath.join(home, "bin/npm"), "echo 10.0.0");
      const probe = NodePath.join(home, "probe.cjs");
      await NodeFSP.writeFile(probe, remoteDeviceScript("fixture", "probe"));
      const result = await exec(
        "/bin/sh",
        ["-c", `${remoteDeviceEnvironment}\n"$NODE" "$PROBE" && ${after}`],
        {
          env: {
            HOME: home,
            PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
            NODE: process.execPath,
            PROBE: probe,
            ...env,
          },
        },
      );
      const [inventory = "", ...rest] = result.stdout.trim().split("\n");
      const android = JSON.parse(inventory).platforms.find(
        (entry: { platform: string }) => entry.platform === "android",
      );
      return { android, after: rest.join("\n") };
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });

it.effect("does not offer Android when the SDK adb cannot run", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const { android } = yield* probeAndroid(async (home) => {
      const sdk = NodePath.join(home, "sdk");
      await completeSdk(sdk, "exit 1");
      return { ANDROID_HOME: sdk };
    });
    expect(android).toEqual({ platform: "android", available: false, reason: expect.any(String) });
  }),
);

it.effect("does not offer Android when SDK tools are directories", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const { android } = yield* probeAndroid(async (home) => {
      const sdk = NodePath.join(home, "sdk");
      await executable(NodePath.join(sdk, "platform-tools/adb"), "echo Android Debug Bridge");
      await NodeFSP.mkdir(NodePath.join(sdk, "emulator/emulator"), { recursive: true });
      await NodeFSP.mkdir(NodePath.join(sdk, "cmdline-tools/latest/bin/avdmanager"), {
        recursive: true,
      });
      return { ANDROID_HOME: sdk };
    });
    expect(android).toEqual({
      platform: "android",
      available: false,
      reason: expect.stringContaining("Android Emulator"),
    });
  }),
);

it.effect("uses the SDK the probe accepted for later SSH commands", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    let sdk = "";
    const result = yield* probeAndroid(async (home) => {
      // Incomplete default locations must not shadow the configured SDK.
      await NodeFSP.mkdir(NodePath.join(home, "Library/Android/sdk"), { recursive: true });
      await NodeFSP.mkdir(NodePath.join(home, "Android/Sdk"), { recursive: true });
      sdk = NodePath.join(home, "custom-sdk");
      await completeSdk(sdk);
      return { ANDROID_SDK_ROOT: sdk };
    }, "command -v emulator");
    expect(result.android).toEqual({ platform: "android", available: true });
    expect(result.after).toBe(NodePath.join(sdk, "emulator/emulator"));
  }),
);

it.effect("finds Android Studio Java for a non-interactive SSH session", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zxcz-ssh-java-"));
      try {
        const javaHome = NodePath.join(home, ".local/opt/android-studio/jbr");
        await NodeFSP.mkdir(NodePath.join(javaHome, "bin"), { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(javaHome, "bin/java"),
          "#!/bin/sh\necho test-java\n",
          { mode: 0o755 },
        );
        const result = await exec("/bin/sh", ["-c", `${remoteDeviceEnvironment}\njava`], {
          env: { HOME: home, PATH: "/nonexistent", JAVA_HOME: "" },
        });
        expect(result.stdout.trim()).toBe("test-java");
      } finally {
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

it.effect("preserves shell metacharacters and newlines in remote arguments", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const value = "quotes ' \" ; $(echo expanded) $HOME\nnext line";
      const result = await exec("sh", ["-c", `printf %s ${quoteRemoteArg(value)}`]);
      expect(result.stdout).toBe(value);
    });
  }),
);

it.effect("rejects a Node release below the pinned agent-device engine floor", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const probe = NodeChildProcess.spawnSync(process.execPath, [], {
      input:
        `Object.defineProperty(process.versions, "node", { value: "22.11.0" });\n` +
        remoteDeviceScript("owner", "probe"),
      env: { HOME: NodeOS.tmpdir(), PATH: NodePath.dirname(process.execPath) },
      encoding: "utf8",
    });
    expect(probe.status).not.toBe(0);
    expect(probe.stderr).toContain("Node 22.12 or newer");
  }),
);

it.effect("stops a daemon left for its owner when starting without agent tools", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zxcz-ssh-start-"));
      try {
        const state = NodePath.join(home, ".zxcz/device/hosts/owner");
        const daemonFile = NodePath.join(state, "daemon.json");
        const calls = NodePath.join(home, "calls");
        const failMarker = NodePath.join(home, "fail-stop");
        const entry = NodePath.join(home, "agent-device.mjs");
        await NodeFSP.mkdir(NodePath.join(home, "bin"));
        await NodeFSP.mkdir(state, { recursive: true });
        await NodeFSP.writeFile(
          entry,
          `import * as fs from "node:fs";
fs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + "\\n");
if (fs.existsSync(${JSON.stringify(failMarker)})) process.exitCode = 1;`,
        );
        await NodeFSP.writeFile(
          NodePath.join(state, "agent.json"),
          JSON.stringify({ entryPath: entry }),
        );
        await NodeFSP.writeFile(daemonFile, JSON.stringify({ httpPort: 1, token: "claims" }));
        // An empty PATH leaves no platforms, so the script ends right after the daemon check.
        const start = () =>
          NodeChildProcess.spawnSync(process.execPath, [], {
            input: remoteDeviceScript("owner", "start"),
            env: { HOME: home, PATH: NodePath.join(home, "bin") },
            encoding: "utf8",
          });
        await NodeFSP.writeFile(failMarker, "");
        expect(start().stderr).toContain("Could not stop the agent-device daemon");
        expect(await NodeFSP.readFile(daemonFile, "utf8")).toContain("claims");
        await NodeFSP.rm(failMarker);
        expect(start().stderr).toContain("Android SDK was not found");
        await expect(NodeFSP.access(daemonFile)).rejects.toThrow();
        expect(await NodeFSP.readFile(calls, "utf8")).toBe(
          `daemon stop --state-dir ${state}\ndaemon stop --state-dir ${state}\n`,
        );
      } finally {
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

it.effect("keeps a daemon record its missing agent CLI cannot stop", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zxcz-ssh-start-"));
      try {
        const state = NodePath.join(home, ".zxcz/device/hosts/owner");
        const daemonFile = NodePath.join(state, "daemon.json");
        await NodeFSP.mkdir(NodePath.join(home, "bin"));
        await NodeFSP.mkdir(state, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(state, "agent.json"),
          JSON.stringify({ entryPath: NodePath.join(home, "missing/agent-device.mjs") }),
        );
        const start = async (pid: number) => {
          await NodeFSP.writeFile(
            daemonFile,
            JSON.stringify({ pid, httpPort: 1, token: "claims" }),
          );
          return NodeChildProcess.spawnSync(process.execPath, [], {
            input: remoteDeviceScript("owner", "start"),
            env: { HOME: home, PATH: NodePath.join(home, "bin") },
            encoding: "utf8",
          });
        };
        // This test process stands in for a daemon that is still running.
        expect((await start(process.pid)).stderr).toContain(
          "Could not stop the agent-device daemon",
        );
        expect(await NodeFSP.readFile(daemonFile, "utf8")).toContain("claims");
        const exited = NodeChildProcess.spawnSync(process.execPath, ["-e", ""]).pid;
        expect((await start(exited)).stderr).toContain("Android SDK was not found");
        await expect(NodeFSP.access(daemonFile)).rejects.toThrow();
      } finally {
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

it.effect("starts the hub requiring a session token and reports the one it printed", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zxcz-ssh-hub-"));
      const run = (mode: "start" | "stop") =>
        NodeChildProcess.spawnSync(process.execPath, [], {
          input: remoteDeviceScript("owner", mode),
          env: {
            HOME: home,
            PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
            ANDROID_HOME: NodePath.join(home, "sdk"),
          },
          encoding: "utf8",
        });
      try {
        const state = NodePath.join(home, ".zxcz/device/hosts/owner");
        const install = NodePath.join(
          home,
          ".zxcz/device/tools",
          `expo-device-hub@${DEVICE_HUB_VERSION}`,
        );
        const entry = NodePath.join(install, "node_modules/expo-device-hub/dist/server/cli.mjs");
        await completeSdk(NodePath.join(home, "sdk"));
        await NodeFSP.mkdir(NodePath.dirname(entry), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(install, ".install-complete"), DEVICE_HUB_VERSION);
        // Stands in for the hub: it serves /readyz and prints its startup link.
        await NodeFSP.writeFile(
          entry,
          `import * as http from "node:http";
const args = process.argv.slice(2);
const token = args.includes("--require-token") ? "printed-token" : undefined;
http.createServer((_request, response) => response.end("ok")).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1", () => {
  console.log("  Local:   http://localhost/" + (token ? "?token=" + token : ""));
  console.log("state-dir=" + process.env.EXPO_DEVICE_HUB_STATE_DIR);
});`,
        );

        const started = run("start");
        expect(started.stderr).toBe("");
        expect(JSON.parse(started.stdout).hubToken).toBe("printed-token");
        expect(
          JSON.parse(await NodeFSP.readFile(NodePath.join(state, "hub.json"), "utf8")).token,
        ).toBe("printed-token");
        expect((await NodeFSP.stat(NodePath.join(state, "hub.log"))).mode & 0o077).toBe(0);
        expect(await NodeFSP.readFile(NodePath.join(state, "hub.log"), "utf8")).toContain(
          `state-dir=${state}\n`,
        );
      } finally {
        run("stop");
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

// Legacy compatibility: hosts with an existing ~/.t3/device tree must be read by probe
// without mutating disk, migrated in place to ~/.zxcz/device on start, and never clobber
// an already-populated ~/.zxcz/device directory.
it.effect(
  "reads legacy ~/.t3/device on probe and migrates it in place to ~/.zxcz/device on start",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      yield* Effect.promise(async () => {
        const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zxcz-ssh-migrate-"));
        const run = (mode: "probe" | "start" | "stop") =>
          NodeChildProcess.spawnSync(process.execPath, [], {
            input: remoteDeviceScript("owner", mode),
            env: {
              HOME: home,
              PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
              ANDROID_HOME: NodePath.join(home, "sdk"),
            },
            encoding: "utf8",
          });
        try {
          const legacyRoot = NodePath.join(home, ".t3/device");
          const canonicalRoot = NodePath.join(home, ".zxcz/device");
          const legacyState = NodePath.join(legacyRoot, "hosts/owner");
          const canonicalState = NodePath.join(canonicalRoot, "hosts/owner");
          const legacyHubInstall = NodePath.join(
            legacyRoot,
            "tools",
            `expo-device-hub@${DEVICE_HUB_VERSION}`,
          );
          const legacyHubEntry = NodePath.join(
            legacyHubInstall,
            "node_modules/expo-device-hub/dist/server/cli.mjs",
          );
          const legacyAgentEntry = NodePath.join(
            legacyRoot,
            "tools",
            "agent-device@0.0.1/node_modules/agent-device/bin/agent-device.mjs",
          );
          const calls = NodePath.join(home, "agent-stop-calls");

          await executable(NodePath.join(home, "bin/npm"), "echo 10.0.0");
          await completeSdk(NodePath.join(home, "sdk"));
          await NodeFSP.mkdir(NodePath.dirname(legacyHubEntry), { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(legacyHubInstall, ".install-complete"),
            DEVICE_HUB_VERSION,
          );
          await NodeFSP.writeFile(
            legacyHubEntry,
            `import * as http from "node:http";
const args = process.argv.slice(2);
const token = args.includes("--require-token") ? "migrated-token" : undefined;
http.createServer((_request, response) => response.end("ok")).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1", () => {
  console.log("  Local:   http://localhost/" + (token ? "?token=" + token : ""));
});`,
          );
          await NodeFSP.mkdir(NodePath.dirname(legacyAgentEntry), { recursive: true });
          await NodeFSP.writeFile(
            legacyAgentEntry,
            `import * as fs from "node:fs";
fs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + "\\n");`,
          );
          await NodeFSP.mkdir(legacyState, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(legacyState, "agent.json"),
            JSON.stringify({ entryPath: legacyAgentEntry }),
          );
          await NodeFSP.writeFile(
            NodePath.join(legacyState, "daemon.json"),
            JSON.stringify({ httpPort: 1, token: "legacy-claims" }),
          );

          // 1. Probe sees the installed legacy hub without mutating ~/.t3/device.
          const probed = run("probe");
          expect(probed.status).toBe(0);
          expect(JSON.parse(probed.stdout).tools.hub.installedVersions).toEqual([
            DEVICE_HUB_VERSION,
          ]);
          await expect(NodeFSP.access(legacyRoot)).resolves.toBeUndefined();
          await expect(NodeFSP.access(canonicalRoot)).rejects.toThrow();

          // 2. Start migrates ~/.t3/device -> ~/.zxcz/device, leaves a ~/.t3/device compat symlink
          //    so other owners on the same host keep working, stops legacy daemon via rebased CLI,
          //    and reuses the migrated hub installation under ~/.zxcz/device.
          const started = run("start");
          expect(started.status).toBe(0);
          expect(started.stderr).toBe("");
          expect(JSON.parse(started.stdout).hubToken).toBe("migrated-token");
          await expect(NodeFSP.access(canonicalRoot)).resolves.toBeUndefined();
          expect((await NodeFSP.lstat(legacyRoot)).isSymbolicLink()).toBe(true);
          expect(await NodeFSP.realpath(legacyRoot)).toBe(await NodeFSP.realpath(canonicalRoot));
          await expect(
            NodeFSP.access(NodePath.join(canonicalState, "daemon.json")),
          ).rejects.toThrow();
          expect(await NodeFSP.readFile(calls, "utf8")).toBe(
            `daemon stop --state-dir ${canonicalState}\n`,
          );
          expect(
            JSON.parse(await NodeFSP.readFile(NodePath.join(canonicalState, "hub.json"), "utf8"))
              .token,
          ).toBe("migrated-token");
        } finally {
          run("stop");
          await NodeFSP.rm(home, { recursive: true, force: true });
        }
      });
    }),
);

it.effect("prefers existing ~/.zxcz/device over leftover ~/.t3/device without clobbering", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zxcz-ssh-coexist-"));
      try {
        const legacyRoot = NodePath.join(home, ".t3/device");
        const canonicalRoot = NodePath.join(home, ".zxcz/device");
        await executable(NodePath.join(home, "bin/npm"), "echo 10.0.0");
        await NodeFSP.mkdir(NodePath.join(legacyRoot, "hosts/owner"), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(legacyRoot, "marker"), "legacy");
        await NodeFSP.mkdir(NodePath.join(canonicalRoot, "hosts/owner"), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(canonicalRoot, "marker"), "canonical");

        const stopped = NodeChildProcess.spawnSync(process.execPath, [], {
          input: remoteDeviceScript("owner", "stop"),
          env: { HOME: home, PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin` },
          encoding: "utf8",
        });
        expect(stopped.status).toBe(0);
        expect(await NodeFSP.readFile(NodePath.join(canonicalRoot, "marker"), "utf8")).toBe(
          "canonical",
        );
        expect(await NodeFSP.readFile(NodePath.join(legacyRoot, "marker"), "utf8")).toBe("legacy");
      } finally {
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

it.effect(
  "links ~/.zxcz/device to the target when legacy ~/.t3/device is a directory symlink",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      yield* Effect.promise(async () => {
        const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zxcz-ssh-symlink-"));
        try {
          const externalTarget = NodePath.join(home, "external-mount/device");
          const legacyRoot = NodePath.join(home, ".t3/device");
          const canonicalRoot = NodePath.join(home, ".zxcz/device");
          await executable(NodePath.join(home, "bin/npm"), "echo 10.0.0");
          await NodeFSP.mkdir(NodePath.join(externalTarget, "hosts/owner"), { recursive: true });
          await NodeFSP.writeFile(NodePath.join(externalTarget, "marker"), "mounted");
          await NodeFSP.mkdir(NodePath.dirname(legacyRoot), { recursive: true });
          await NodeFSP.symlink(externalTarget, legacyRoot, "dir");

          const stopped = NodeChildProcess.spawnSync(process.execPath, [], {
            input: remoteDeviceScript("owner", "stop"),
            env: { HOME: home, PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin` },
            encoding: "utf8",
          });
          expect(stopped.status).toBe(0);
          expect((await NodeFSP.lstat(canonicalRoot)).isSymbolicLink()).toBe(true);
          expect(await NodeFSP.realpath(canonicalRoot)).toBe(
            await NodeFSP.realpath(externalTarget),
          );
          expect(await NodeFSP.readFile(NodePath.join(canonicalRoot, "marker"), "utf8")).toBe(
            "mounted",
          );
        } finally {
          await NodeFSP.rm(home, { recursive: true, force: true });
        }
      });
    }),
);

it.effect(
  "links ~/.zxcz/device to ~/.t3/device on EXDEV without copying or deleting legacy tree",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      yield* Effect.promise(async () => {
        const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zxcz-ssh-exdev-"));
        try {
          const legacyRoot = NodePath.join(home, ".t3/device");
          const canonicalRoot = NodePath.join(home, ".zxcz/device");
          await executable(NodePath.join(home, "bin/npm"), "echo 10.0.0");
          await NodeFSP.mkdir(NodePath.join(legacyRoot, "hosts/owner"), { recursive: true });
          await NodeFSP.writeFile(NodePath.join(legacyRoot, "marker"), "live-tree");

          const forceExdevPrelude = `
const __fs = require('node:fs');
const __origRename = __fs.renameSync;
__fs.renameSync = (from, to) => {
  if (String(from).endsWith('.t3/device') && String(to).endsWith('.zxcz/device')) {
    const err = new Error('cross-device link not permitted');
    err.code = 'EXDEV';
    throw err;
  }
  return __origRename.call(__fs, from, to);
};
`;
          const stopped = NodeChildProcess.spawnSync(process.execPath, [], {
            input: forceExdevPrelude + remoteDeviceScript("owner", "stop"),
            env: { HOME: home, PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin` },
            encoding: "utf8",
          });
          expect(stopped.status).toBe(0);
          expect((await NodeFSP.lstat(canonicalRoot)).isSymbolicLink()).toBe(true);
          expect((await NodeFSP.lstat(legacyRoot)).isDirectory()).toBe(true);
          expect(await NodeFSP.realpath(canonicalRoot)).toBe(await NodeFSP.realpath(legacyRoot));
          expect(await NodeFSP.readFile(NodePath.join(canonicalRoot, "marker"), "utf8")).toBe(
            "live-tree",
          );
        } finally {
          await NodeFSP.rm(home, { recursive: true, force: true });
        }
      });
    }),
);

it.effect("executes remote command inside .zxcz or legacy .t3 host cwd via brace group", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zxcz-ssh-cwd-"));
      try {
        const legacyHost = NodePath.join(home, ".t3/device/hosts/owner");
        const canonicalHost = NodePath.join(home, ".zxcz/device/hosts/owner");
        await NodeFSP.mkdir(legacyHost, { recursive: true });
        const cmd = `{ cd "$HOME/.zxcz/device/hosts/owner" 2>/dev/null || cd "$HOME/.t3/device/hosts/owner"; } && exec pwd`;

        const legacyRun = await exec("/bin/sh", ["-c", cmd], { env: { HOME: home } });
        expect(await NodeFSP.realpath(legacyRun.stdout.trim())).toBe(
          await NodeFSP.realpath(legacyHost),
        );

        await NodeFSP.mkdir(canonicalHost, { recursive: true });
        const canonicalRun = await exec("/bin/sh", ["-c", cmd], { env: { HOME: home } });
        expect(await NodeFSP.realpath(canonicalRun.stdout.trim())).toBe(
          await NodeFSP.realpath(canonicalHost),
        );
      } finally {
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

it.effect("falls back to valid ~/.t3/device when ~/.zxcz/device is a dangling symlink", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zxcz-ssh-dangling-"));
      try {
        const legacyRoot = NodePath.join(home, ".t3/device");
        const canonicalRoot = NodePath.join(home, ".zxcz/device");
        await executable(NodePath.join(home, "bin/npm"), "echo 10.0.0");
        await NodeFSP.mkdir(NodePath.join(legacyRoot, "hosts/owner"), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(legacyRoot, "marker"), "legacy-ok");
        await NodeFSP.mkdir(NodePath.dirname(canonicalRoot), { recursive: true });
        await NodeFSP.symlink(NodePath.join(home, "missing-target"), canonicalRoot, "dir");

        const stopped = NodeChildProcess.spawnSync(process.execPath, [], {
          input: remoteDeviceScript("owner", "stop"),
          env: { HOME: home, PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin` },
          encoding: "utf8",
        });
        expect(stopped.status).toBe(0);
        expect(stopped.stderr).toBe("");
        expect((await NodeFSP.lstat(canonicalRoot)).isSymbolicLink()).toBe(true);
        expect(await NodeFSP.readFile(NodePath.join(legacyRoot, "marker"), "utf8")).toBe(
          "legacy-ok",
        );
      } finally {
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

it.effect(
  "detects runningVersion when record.entryPath uses legacy symlink and ps uses canonical path",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      yield* Effect.promise(async () => {
        const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zxcz-ssh-alias-ver-"));
        try {
          const canonicalRoot = NodePath.join(home, ".zxcz/device");
          const legacyRoot = NodePath.join(home, ".t3/device");
          const state = NodePath.join(canonicalRoot, "hosts/owner");
          const installDir = NodePath.join(
            canonicalRoot,
            "tools",
            `expo-device-hub@${DEVICE_HUB_VERSION}`,
          );
          const canonicalEntry = NodePath.join(
            installDir,
            "node_modules/expo-device-hub/dist/server/cli.mjs",
          );
          const legacyEntry = NodePath.join(
            legacyRoot,
            "tools",
            `expo-device-hub@${DEVICE_HUB_VERSION}`,
            "node_modules/expo-device-hub/dist/server/cli.mjs",
          );
          await executable(NodePath.join(home, "bin/npm"), "echo 10.0.0");
          await NodeFSP.mkdir(NodePath.dirname(canonicalEntry), { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(installDir, ".install-complete"),
            DEVICE_HUB_VERSION,
          );
          await NodeFSP.writeFile(canonicalEntry, "");
          await NodeFSP.mkdir(NodePath.dirname(legacyRoot), { recursive: true });
          await NodeFSP.symlink(canonicalRoot, legacyRoot, "dir");
          await NodeFSP.mkdir(state, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(state, "hub.json"),
            JSON.stringify({
              owner: "owner",
              pid: process.pid,
              port: 1234,
              entryPath: legacyEntry,
            }),
          );

          const mockPsPrelude = `
const __cp = require('node:child_process');
const __origSpawnSync = __cp.spawnSync;
__cp.spawnSync = (cmd, args, opts) => {
  if (cmd === 'ps') return { status: 0, stdout: ${JSON.stringify(`node ${canonicalEntry} --port 1234\n`)}, stderr: '' };
  return __origSpawnSync.call(__cp, cmd, args, opts);
};
`;
          const probed = NodeChildProcess.spawnSync(process.execPath, [], {
            input: mockPsPrelude + remoteDeviceScript("owner", "probe"),
            env: { HOME: home, PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin` },
            encoding: "utf8",
          });
          expect(probed.status).toBe(0);
          expect(JSON.parse(probed.stdout).tools.hub.runningVersion).toBe(DEVICE_HUB_VERSION);
        } finally {
          await NodeFSP.rm(home, { recursive: true, force: true });
        }
      });
    }),
);

it.effect(
  "selects legacy root per owner when both ~/.zxcz/device and ~/.t3/device exist independently",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      yield* Effect.promise(async () => {
        const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zxcz-ssh-per-owner-"));
        try {
          const canonicalRoot = NodePath.join(home, ".zxcz/device");
          const legacyRoot = NodePath.join(home, ".t3/device");
          const legacyOwnerState = NodePath.join(legacyRoot, "hosts/legacy-owner");
          await executable(NodePath.join(home, "bin/npm"), "echo 10.0.0");
          await NodeFSP.mkdir(NodePath.join(canonicalRoot, "hosts/other-owner"), {
            recursive: true,
          });
          await NodeFSP.mkdir(legacyOwnerState, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(legacyOwnerState, "hub.json"),
            JSON.stringify({
              owner: "legacy-owner",
              pid: 999999,
              port: 1234,
              entryPath: "/nonexistent/cli.mjs",
            }),
          );

          const stopped = NodeChildProcess.spawnSync(process.execPath, [], {
            input: remoteDeviceScript("legacy-owner", "stop"),
            env: { HOME: home, PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin` },
            encoding: "utf8",
          });
          expect(stopped.status).toBe(0);
          await expect(
            NodeFSP.access(NodePath.join(legacyOwnerState, "hub.json")),
          ).rejects.toThrow();
          await expect(
            NodeFSP.access(NodePath.join(canonicalRoot, "hosts/legacy-owner")),
          ).rejects.toThrow();
        } finally {
          await NodeFSP.rm(home, { recursive: true, force: true });
        }
      });
    }),
);

it.effect(
  "stopHub matches physical entry aliases on stop and preserves hub.json if identity cannot be confirmed",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      yield* Effect.promise(async () => {
        const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zxcz-ssh-stophub-"));
        try {
          const canonicalRoot = NodePath.join(home, ".zxcz/device");
          const legacyRoot = NodePath.join(home, ".t3/device");
          const state = NodePath.join(canonicalRoot, "hosts/owner");
          const installDir = NodePath.join(
            canonicalRoot,
            "tools",
            `expo-device-hub@${DEVICE_HUB_VERSION}`,
          );
          const canonicalEntry = NodePath.join(
            installDir,
            "node_modules/expo-device-hub/dist/server/cli.mjs",
          );
          const legacyEntry = NodePath.join(
            legacyRoot,
            "tools",
            `expo-device-hub@${DEVICE_HUB_VERSION}`,
            "node_modules/expo-device-hub/dist/server/cli.mjs",
          );
          const hubFile = NodePath.join(state, "hub.json");
          const killedFile = NodePath.join(home, "killed");
          await executable(NodePath.join(home, "bin/npm"), "echo 10.0.0");
          await NodeFSP.mkdir(NodePath.dirname(canonicalEntry), { recursive: true });
          await NodeFSP.writeFile(canonicalEntry, "");
          await NodeFSP.mkdir(NodePath.dirname(legacyRoot), { recursive: true });
          await NodeFSP.symlink(canonicalRoot, legacyRoot, "dir");
          await NodeFSP.mkdir(state, { recursive: true });

          // 1. hub.json records legacy .t3 path while ps reports canonical .zxcz path -> SIGTERM sent & hub.json removed.
          await NodeFSP.writeFile(
            hubFile,
            JSON.stringify({
              owner: "owner",
              pid: process.pid,
              port: 4321,
              entryPath: legacyEntry,
            }),
          );
          const aliasPrelude = `
const __fs = require('node:fs');
const __cp = require('node:child_process');
const __origSpawnSync = __cp.spawnSync;
__cp.spawnSync = (cmd, args, opts) => {
  if (cmd === 'ps') return { status: 0, stdout: ${JSON.stringify(`node ${canonicalEntry} --port 4321\n`)}, stderr: '' };
  return __origSpawnSync.call(__cp, cmd, args, opts);
};
const __origKill = process.kill;
process.kill = (pid, sig) => {
  if (sig === 'SIGTERM') { __fs.writeFileSync(${JSON.stringify(killedFile)}, String(pid)); return true; }
  return __origKill.call(process, pid, sig);
};
`;
          const stoppedOk = NodeChildProcess.spawnSync(process.execPath, [], {
            input: aliasPrelude + remoteDeviceScript("owner", "stop"),
            env: { HOME: home, PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin` },
            encoding: "utf8",
          });
          expect(stoppedOk.status).toBe(0);
          expect(await NodeFSP.readFile(killedFile, "utf8")).toBe(String(process.pid));
          await expect(NodeFSP.access(hubFile)).rejects.toThrow();

          // 2. Live process whose ps command cannot be confirmed -> fails and preserves hub.json.
          await NodeFSP.writeFile(
            hubFile,
            JSON.stringify({
              owner: "owner",
              pid: process.pid,
              port: 4321,
              entryPath: legacyEntry,
            }),
          );
          const unconfirmedPrelude = `
const __cp = require('node:child_process');
const __origSpawnSync = __cp.spawnSync;
__cp.spawnSync = (cmd, args, opts) => {
  if (cmd === 'ps') return { status: 1, stdout: '', stderr: 'ps unavailable' };
  return __origSpawnSync.call(__cp, cmd, args, opts);
};
`;
          const stoppedFail = NodeChildProcess.spawnSync(process.execPath, [], {
            input: unconfirmedPrelude + remoteDeviceScript("owner", "stop"),
            env: { HOME: home, PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin` },
            encoding: "utf8",
          });
          expect(stoppedFail.status).not.toBe(0);
          expect(stoppedFail.stderr).toContain("Could not confirm or stop the device hub");
          await expect(NodeFSP.access(hubFile)).resolves.toBeUndefined();
        } finally {
          await NodeFSP.rm(home, { recursive: true, force: true });
        }
      });
    }),
);
