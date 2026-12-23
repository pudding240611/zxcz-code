// @effect-diagnostics nodeBuiltinImport:off -- fake systemd binaries live in a temp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { makeCodexAppServerSpawnCommand } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "./providerProcesses.ts";
import { classifyScope, make, ownedAgentSlice, type ScopeState } from "./agentScope.ts";

const GiB = 1024 ** 3;
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  totalmem: () => 24 * 1024 ** 3,
  availableParallelism: () => 4,
}));
const userSlice = "/user.slice/user-1000.slice";
const cgroupPath = `${userSlice}/user@1000.service/app.slice/zxcz.service`;
const agentSlice = "app-zxcz-agents.slice";
const memoryMaxBytes = 12 * GiB - Math.floor(12 * GiB * 0.22);
const memoryHighBytes = Math.floor(memoryMaxBytes * 0.85);
const defaultProperties = [
  `MemoryHigh=${memoryHighBytes}`,
  `MemoryMax=${memoryMaxBytes}`,
  `MemorySwapMax=${GiB}`,
  "CPUQuota=250%",
];

const propertiesOf = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls
    .filter(([, verb, , slice]) => verb === "set-property" && slice === agentSlice)
    .map((args) => args.slice(4));

const running: ScopeState = {
  loadState: "loaded",
  activeState: "active",
  result: "success",
  oomPolicy: "stop",
  oomKills: 0,
  populated: true,
  controlGroup: "",
};

describe("classifyScope", () => {
  it("reports an OOM kill only once systemd records it", () => {
    expect(classifyScope({ ...running, activeState: "failed", result: "oom-kill" })).toBe(
      "oom-killed",
    );
    expect(classifyScope({ ...running, oomKills: 1 })).toBe("stopping");
    expect(classifyScope({ ...running, populated: false })).toBe("stopping");
    expect(classifyScope({ ...running, activeState: "deactivating" })).toBe("stopping");
  });
});

interface FakeUnit {
  activeState: string;
  result: string;
  oomPolicy?: string;
  controlGroup?: string;
}

const withFakeSystemd = <A, E>(
  body: (input: {
    readonly scope: Effect.Success<typeof make>;
    readonly units: Map<string, FakeUnit>;
    readonly calls: ReadonlyArray<ReadonlyArray<string>>;
    readonly failingVerbs: Set<string>;
    /** Units the journal records as killed by systemd-oomd. */
    readonly oomdKills: Set<string>;
    readonly stateDir: string;
    readonly cgroupRoot: string;
    readonly cgroupFiles: Map<string, string>;
    readonly env: NodeJS.ProcessEnv;
  }) => Effect.Effect<A, E>,
  // A user manager older than systemd 253 rejects OOMPolicy on scopes.
  {
    oomPolicy = true,
    stopFails = false,
    leftovers = false,
    legacyLeftovers = false,
    liveOwner = false,
    noBinSh = false,
    noScopes = false,
    noSwapOrCpuController = false,
  }: {
    readonly oomPolicy?: boolean;
    readonly stopFails?: boolean;
    readonly leftovers?: boolean;
    readonly legacyLeftovers?: boolean;
    readonly liveOwner?: boolean;
    readonly noBinSh?: boolean;
    readonly noScopes?: boolean;
    readonly noSwapOrCpuController?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-scope-"));
    for (const name of ["systemd-run", "systemctl", "agent", "sh"]) {
      NodeFS.writeFileSync(NodePath.join(bin, name), "", { mode: 0o755 });
    }
    const cgroupRoot = NodePath.join(bin, "cgroup");
    const cgroupFiles = new Map([
      ["/proc/self/cgroup", `0::${cgroupPath}\n`],
      ["/proc/meminfo", `SwapTotal: ${(2 * GiB) / 1024} kB\n`],
      [`/sys/fs/cgroup${userSlice}/memory.max`, String(12 * GiB)],
      [`/sys/fs/cgroup${userSlice}/cpu.max`, "300000 100000"],
    ]);
    const env: NodeJS.ProcessEnv = noScopes
      ? { PATH: bin }
      : { PATH: bin, XDG_RUNTIME_DIR: "/run/user/1" };
    const units = new Map<string, FakeUnit>();
    const calls: Array<ReadonlyArray<string>> = [];
    const failingVerbs = new Set<string>();
    const oomdKills = new Set<string>();
    const output = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
      stdout,
      stderr: "",
      code: ChildProcessSpawner.ExitCode(code),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    });
    const runner = ProcessRunner.ProcessRunner.of({
      run: ({ args }) =>
        Effect.sync(() => {
          calls.push(args);
          if (!oomPolicy && args.some((arg) => arg.startsWith("--property=OOMPolicy="))) {
            return output("", 1);
          }
          const [, verb, unit = ""] = args;
          if (failingVerbs.has(verb!)) return output("", 1);
          if (verb?.startsWith("--user-unit=")) {
            return output(oomdKills.has(verb.slice("--user-unit=".length)) ? "killed\n" : "");
          }
          if (
            noSwapOrCpuController &&
            verb === "set-property" &&
            args.some((arg) => arg.startsWith("CPUQuota="))
          ) {
            return { ...output("", 1), stderr: "CPU controller unavailable" };
          }
          if (stopFails && verb === "stop") {
            return {
              ...output(""),
              stderr: `Failed to stop ${args.at(-1)}: Operation failed.`,
              code: ChildProcessSpawner.ExitCode(1),
            };
          }
          if (verb === "reset-failed") units.delete(unit);
          if (verb !== "show") return output("");
          const state = units.get(unit);
          return output(
            state === undefined
              ? "LoadState=not-found\nActiveState=inactive\nResult=success\n"
              : `LoadState=loaded\nActiveState=${state.activeState}\nResult=${state.result}\n` +
                  `OOMPolicy=${state.oomPolicy ?? ""}\nControlGroup=${state.controlGroup ?? ""}\n`,
          );
        }),
    });
    const fileSystem = yield* FileSystem.FileSystem;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    if (leftovers) {
      units.set(ownedAgentSlice(stateDir), { activeState: "active", result: "success" });
    }
    if (legacyLeftovers) {
      units.set(ownedAgentSlice(stateDir).replace(/^app-zxcz-/, "app-t3code-"), {
        activeState: "active",
        result: "success",
      });
    }
    const scope = yield* make.pipe(
      Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: liveOwner }),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        exists: (path) =>
          noBinSh && path === "/bin/sh" ? Effect.succeed(false) : fileSystem.exists(path),
        // Synchronous, so TestClock.adjust runs a stop from its sleep to its next one.
        readFileString: (path) =>
          Effect.sync(() => {
            const contents = cgroupFiles.get(path);
            if (contents !== undefined) return contents;
            const target = path.replace("/sys/fs/cgroup", cgroupRoot);
            return NodeFS.existsSync(target) ? NodeFS.readFileSync(target, "utf8") : "";
          }),
        writeFileString: (path, data, options) =>
          fileSystem.writeFileString(path.replace("/sys/fs/cgroup", cgroupRoot), data, options),
      }),
    );
    return yield* body({
      scope,
      units,
      calls,
      failingVerbs,
      oomdKills,
      stateDir,
      cgroupRoot,
      cgroupFiles,
      env,
    }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(bin, { recursive: true, force: true }))),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

/** Reports an exit no journal record explains, so stop() looks for one until it gives up. */
const stopUnexplained = Effect.fnUntraced(function* (
  scope: Effect.Success<typeof make>,
  unit: string,
) {
  const stopping = yield* Effect.forkChild(scope.stop(unit, { sigkill: true }));
  yield* TestClock.adjust("2 seconds");
  yield* Fiber.join(stopping);
});

const unitOf = (launch: Pick<ChildProcess.StandardCommand, "args">) =>
  launch.args
    .map(String)
    .find((arg) => arg.startsWith("--unit="))
    ?.slice("--unit=".length) ?? "";

const sliceOf = (launch: { readonly args: ReadonlyArray<string> }) =>
  launch.args.find((arg) => arg.startsWith("--slice="))?.slice("--slice=".length) ?? "";

/** An active scope as systemd and the kernel report it, with the agent itself gone. */
const exitedAgent = (
  units: Map<string, FakeUnit>,
  cgroupRoot: string,
  unit: string,
  {
    populated,
    oomKills,
    oomPolicy = "stop",
    procs = [],
  }: {
    readonly populated: boolean;
    readonly oomKills: number | undefined;
    readonly oomPolicy?: string;
    readonly procs?: ReadonlyArray<number>;
  },
) => {
  const controlGroup = `/${unit}`;
  NodeFS.mkdirSync(NodePath.join(cgroupRoot, controlGroup), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(cgroupRoot, controlGroup, "cgroup.events"),
    `populated ${populated ? 1 : 0}\nfrozen 0\n`,
  );
  NodeFS.writeFileSync(
    NodePath.join(cgroupRoot, controlGroup, "cgroup.procs"),
    procs.map((pid) => `${pid}\n`).join(""),
  );
  // An undefined count leaves memory.events unreadable.
  if (oomKills !== undefined) {
    NodeFS.writeFileSync(
      NodePath.join(cgroupRoot, controlGroup, "memory.events"),
      `low 0\nhigh 0\nmax 0\noom ${oomKills}\noom_kill ${oomKills}\noom_group_kill 0\n`,
    );
  }
  units.set(unit, { activeState: "active", result: "success", oomPolicy, controlGroup });
};

const stopsOf = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter(([, verb]) => verb === "stop");
const launchCodex = (
  scope: Effect.Success<typeof make>,
  threadId: string,
  env?: NodeJS.ProcessEnv,
) =>
  makeCodexAppServerSpawnCommand({ command: "agent", args: ["app-server"], threadId, env }).pipe(
    Effect.provideService(AgentScope, scope),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.map(({ command }) => {
      assert(ChildProcess.isStandardCommand(command));
      return command;
    }),
  );

describe("AgentScope service", () => {
  it.effect("launches through sh from PATH when the host has no /bin/sh", () =>
    Effect.gen(function* () {
      const withScopes = yield* withFakeSystemd(({ scope }) =>
        scope.wrap({ command: "agent", args: [], name: "t" }),
      );
      expect(withScopes.command).toBe("/bin/sh");
      const scoped = yield* withFakeSystemd(
        ({ scope }) => scope.wrap({ command: "agent", args: [], name: "t" }),
        { noBinSh: true },
      );
      const unscoped = yield* withFakeSystemd(
        ({ scope }) => scope.wrap({ command: "agent", args: [], name: "t" }),
        { noBinSh: true, noScopes: true },
      );
      for (const launch of [scoped, unscoped]) {
        expect(NodePath.basename(launch.command)).toBe("sh");
        expect(launch.command).not.toBe("/bin/sh");
        expect(NodePath.basename(String(launch.args.at(-1)))).toBe("agent");
      }
      expect(unscoped.args).not.toContain("--scope");
    }),
  );

  it.effect("labels a thread from its newest scope until its next session clears it", () =>
    withFakeSystemd(({ scope, units }) =>
      Effect.gen(function* () {
        const first = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(first), { activeState: "failed", result: "oom-kill" });
        const second = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(second), { activeState: "active", result: "success" });
        expect(yield* scope.oomKilled("a")).toBe(false);

        units.set(unitOf(second), { activeState: "failed", result: "oom-kill" });
        expect(yield* scope.oomKilled("a")).toBe(true);
        units.delete(unitOf(second));
        expect(yield* scope.oomKilled("a")).toBe(true);

        yield* scope.clear("a");
        expect(yield* scope.oomKilled("a")).toBe(false);
      }),
    ),
  );

  it.effect(
    "keeps shared Codex scopes running without attributing their OOM to the launch thread",
    () =>
      withFakeSystemd(({ scope, units, calls }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          expect(agent.args).toContain("--property=OOMPolicy=continue");
          units.set(unitOf(agent), { activeState: "failed", result: "oom-kill" });
          expect(yield* scope.oomKilled("a")).toBe(true);

          const executable = String(agent.args.at(-1));
          const codex = yield* launchCodex(scope, "a", {
            PATH: NodePath.relative(process.cwd(), NodePath.dirname(executable)),
          });
          // Anchored to the cwd for systemd-run, with its ".." kept; it names the same file.
          const anchored = String(codex.args.at(-2));
          expect(NodePath.isAbsolute(anchored)).toBe(true);
          expect(NodePath.resolve(anchored)).toBe(executable);
          expect(codex.args).toContain("--property=OOMPolicy=continue");
          expect(codex.args).not.toContain("--property=OOMPolicy=stop");
          expect(codex.args).toContain("--property=TimeoutStopSec=10s");
          expect(codex.args).toContain("--collect");
          units.set(unitOf(codex), { activeState: "active", result: "success" });
          expect(yield* scope.oomKilled("a")).toBe(false);
          units.set(unitOf(codex), { activeState: "failed", result: "oom-kill" });
          expect(yield* scope.oomKilled("a")).toBe(false);
          expect(
            calls.filter(([, verb, unit]) => verb === "show" && unit === unitOf(codex)),
          ).toEqual([]);
        }),
      ),
  );

  it.effect("labels a continuing scope only for the agent's own OOM kill", () =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const agentPid = 100;
        const launch = Effect.fnUntraced(function* (threadId: string) {
          const unit = unitOf(
            yield* scope.wrap({ command: "agent", args: [], name: "t", threadId }),
          );
          yield* scope.hold(unit, agentPid);
          const observe = (oomKills: number, procs: ReadonlyArray<number>) =>
            exitedAgent(units, cgroupRoot, unit, {
              populated: true,
              oomPolicy: "continue",
              oomKills,
              procs,
            });
          return { unit, observe };
        });

        // A tool's kill was counted while the agent lived; only the next one is the agent's.
        const own = yield* launch("own");
        own.observe(1, [agentPid, 200]);
        expect(yield* scope.oomKilled("own")).toBe(false);
        own.observe(2, [200]);
        yield* scope.stop(own.unit, { sigkill: true });
        expect(yield* scope.oomKilled("own")).toBe(true);

        const tool = yield* launch("tool");
        tool.observe(1, [agentPid, 200]);
        expect(yield* scope.oomKilled("tool")).toBe(false);
        tool.observe(1, [200]);
        yield* stopUnexplained(scope, tool.unit);
        expect(yield* scope.oomKilled("tool")).toBe(false);

        // The same count after an exit that no unexpected SIGKILL caused.
        const exited = yield* launch("exited");
        exited.observe(1, [200]);
        yield* scope.stop(exited.unit, { sigkill: false });
        expect(yield* scope.oomKilled("exited")).toBe(false);

        const forced = yield* launch("forced");
        forced.observe(1, [agentPid, 200]);
        expect(yield* scope.kill("forced")).toBe(true);
        forced.observe(1, [200]);
        yield* scope.stop(forced.unit, { sigkill: true });
        expect(yield* scope.oomKilled("forced")).toBe(false);

        // Someone's kill -9 of the agent, with nothing OOM-killed.
        const single = yield* launch("single");
        single.observe(0, [200]);
        yield* stopUnexplained(scope, single.unit);
        expect(yield* scope.oomKilled("single")).toBe(false);
      }),
    ),
  );

  it.effect("labels a whole-scope kill only when the journal blames systemd-oomd", () =>
    withFakeSystemd(({ scope, oomdKills }) =>
      Effect.gen(function* () {
        // Both units have unloaded as a success by the time the turn fails.
        const killScope = Effect.fnUntraced(function* (threadId: string, byOomd: boolean) {
          const unit = unitOf(
            yield* scope.wrap({ command: "agent", args: [], name: "t", threadId }),
          );
          yield* scope.hold(unit, 100);
          const labeled = yield* Effect.forkChild(scope.oomKilled(threadId));
          const stopping = yield* Effect.forkChild(scope.stop(unit, { sigkill: true }));
          yield* TestClock.adjust("100 millis");
          // The record follows the exit of the scope's last process.
          if (byOomd) oomdKills.add(unit);
          yield* TestClock.adjust("2 seconds");
          yield* Fiber.join(stopping);
          return yield* Fiber.join(labeled);
        });
        expect(yield* killScope("oomd", true)).toBe(true);
        expect(yield* killScope("manual", false)).toBe(false);
      }),
    ),
  );

  it.effect("labels an OOM kill whose exit arrives late, before the delayed stop", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
      Effect.gen(function* () {
        const unit = unitOf(
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" }),
        );
        yield* scope.hold(unit, 100);
        exitedAgent(units, cgroupRoot, unit, {
          populated: true,
          oomPolicy: "continue",
          oomKills: 1,
          procs: [200],
        });
        // The turn fails on the closed pipe before the exit reaches stop().
        const labeled = yield* Effect.forkChild(scope.oomKilled("a"));
        yield* TestClock.adjust("100 millis");
        yield* Effect.forkChild(scope.stop(unit, { sigkill: true, stopDelay: "2 seconds" }));
        yield* TestClock.adjust("100 millis");
        expect(yield* Fiber.join(labeled)).toBe(true);
        expect(stopsOf(calls)).toEqual([]);
        yield* TestClock.adjust("2 seconds");
        expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", unit]]);
      }),
    ),
  );

  it.effect("retries a stop systemctl failed, which would leave the holder running", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot, failingVerbs }) =>
      Effect.gen(function* () {
        const unit = unitOf(
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" }),
        );
        exitedAgent(units, cgroupRoot, unit, {
          populated: true,
          oomPolicy: "continue",
          oomKills: 0,
          procs: [200],
        });
        failingVerbs.add("show");
        yield* scope.stop(unit);
        // The thread's next session does not end the retries.
        yield* scope.clear("a");
        failingVerbs.delete("show");
        failingVerbs.add("stop");
        yield* TestClock.adjust("5 seconds");
        expect(stopsOf(calls)).toHaveLength(1);
        failingVerbs.delete("stop");
        yield* TestClock.adjust("5 seconds");
        yield* TestClock.adjust("1 minute");
        expect(stopsOf(calls)).toHaveLength(2);
      }),
    ),
  );

  it.effect.skipIf(!symlinksSupported)(
    "keeps a symlinked parent in absolute and relative executable paths",
    () =>
      withFakeSystemd(({ scope }) =>
        Effect.gen(function* () {
          const plain = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "s" });
          const bin = NodePath.dirname(String(plain.args.at(-1)));
          NodeFS.mkdirSync(NodePath.join(bin, "real", "sub"), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(bin, "real", "agent"), "", { mode: 0o755 });
          NodeFS.symlinkSync(NodePath.join(bin, "real", "sub"), NodePath.join(bin, "link"));
          // The kernel follows the link before "..", so this names real/agent, not bin/agent.
          const command = `${NodePath.join(bin, "link")}/../agent`;
          const wrapped = yield* scope.wrap({ command, args: [], name: "t", threadId: "s" });
          expect(wrapped.args.at(-1)).toBe(command);
          // A relative path is anchored to the cwd the same way, without collapsing "..".
          const relative = `${NodePath.relative(process.cwd(), NodePath.join(bin, "link"))}/../agent`;
          const anchored = yield* scope.wrap({
            command: relative,
            args: [],
            name: "t",
            threadId: "s",
          });
          expect(anchored.args.at(-1)).toBe(`${process.cwd()}${NodePath.sep}${relative}`);
        }),
      ),
  );

  it.effect.each([{ oomPolicy: true }, { oomPolicy: false }])(
    "Force stop kills a thread's own scope but never a shared Codex scope (OOM policy $oomPolicy)",
    ({ oomPolicy }) =>
      withFakeSystemd(
        ({ scope, units, calls, cgroupRoot }) =>
          Effect.gen(function* () {
            const agent = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "t",
              threadId: "a",
            });
            exitedAgent(units, cgroupRoot, unitOf(agent), { populated: true, oomKills: 0 });
            const codex = yield* launchCodex(scope, "b");
            exitedAgent(units, cgroupRoot, unitOf(codex), { populated: true, oomKills: 0 });

            expect(yield* scope.kill("a")).toBe(true);
            expect(
              NodeFS.readFileSync(NodePath.join(cgroupRoot, unitOf(agent), "cgroup.kill"), "utf8"),
            ).toBe("1");
            expect(yield* scope.kill("b")).toBe(false);
            expect(NodeFS.existsSync(NodePath.join(cgroupRoot, unitOf(codex), "cgroup.kill"))).toBe(
              false,
            );
            expect(calls.filter(([, verb]) => verb === "kill")).toEqual([]);
          }),
        { oomPolicy },
      ),
  );

  it.effect("keeps a running scope while hundreds of other threads launch", () =>
    withFakeSystemd(({ scope, units }) =>
      Effect.gen(function* () {
        const live = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "live" });
        units.set(unitOf(live), { activeState: "active", result: "success" });
        for (let index = 0; index < 600; index++) {
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: `other-${index}` });
        }
        units.set(unitOf(live), { activeState: "failed", result: "oom-kill" });
        expect(yield* scope.oomKilled("live")).toBe(true);
      }),
    ),
  );

  it.effect("delegates every agent scope so rootless containers can manage their cgroups", () =>
    withFakeSystemd(({ scope }) =>
      Effect.gen(function* () {
        const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const codex = yield* launchCodex(scope, "a");
        const terminal = yield* scope.wrap({
          command: "agent",
          args: [],
          name: "terminal",
          survivesRestart: true,
        });
        for (const launch of [agent, codex, terminal]) {
          expect(launch.args).toContain("--property=Delegate=yes");
        }
      }),
    ),
  );

  it.effect("applies and logs the effective cgroup limits at startup", () => {
    const messages: Array<unknown> = [];
    const logger = Logger.make(({ message }) => messages.push(message));
    return withFakeSystemd(({ scope, calls }) =>
      Effect.gen(function* () {
        expect(calls.filter(([, verb]) => verb === "set-property")).toEqual([
          ["--user", "set-property", "--runtime", agentSlice, ...defaultProperties],
          [
            "--user",
            "set-property",
            "--runtime",
            "app-zxcz.slice",
            "CPUWeight=10",
            "IOWeight=10",
            "TasksMax=25%",
          ],
        ]);
        expect(yield* scope.resourceBudget).toEqual({
          effectiveCpuCores: 3,
          memoryMaxBytes,
          memoryHighBytes,
          memorySwapMaxBytes: GiB,
          cpuQuotaPercent: 250,
        });
        expect(messages).toContainEqual([
          "Applied agent slice resource limits",
          expect.objectContaining({
            cgroupPath,
            hostMemoryBytes: 24 * GiB,
            effectiveMemoryBytes: 12 * GiB,
            hostCpuCores: 4,
            effectiveCpuCores: 3,
            effectiveSwapBytes: 2 * GiB,
            MemoryHigh: memoryHighBytes,
            MemoryMax: memoryMaxBytes,
            MemorySwapMax: GiB,
            CPUQuota: "250%",
          }),
        ]);
        expect(propertiesOf(calls)).toHaveLength(1);
      }),
    ).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
  });

  it.effect("applies memory alone if the other controllers reject configuration", () => {
    const messages: Array<unknown> = [];
    const logger = Logger.make(({ message }) => messages.push(message));
    return withFakeSystemd(
      ({ scope, calls, env }) =>
        Effect.gen(function* () {
          env.T3CODE_AGENT_MEMORY_MAX = "8GB";
          expect(yield* scope.resourceBudget).toEqual({
            effectiveCpuCores: 3,
            memoryMaxBytes,
            memoryHighBytes,
          });
          expect(messages).toContainEqual([
            "Ignoring invalid agent resource limit overrides",
            { invalidOverrides: { T3CODE_AGENT_MEMORY_MAX: "8GB" } },
          ]);
          expect(propertiesOf(calls)).toEqual([defaultProperties, defaultProperties.slice(0, 2)]);
          expect(messages.flat()).toContain(
            "Retrying agent resource limits with memory properties only",
          );
        }),
      { noSwapOrCpuController: true },
    ).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
  });

  it.effect("retries failed updates and follows live memory, CPU, swap and override changes", () =>
    withFakeSystemd(({ scope, calls, failingVerbs, cgroupFiles, env }) =>
      Effect.gen(function* () {
        const launch = scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        yield* launch;
        expect(propertiesOf(calls)).toEqual([defaultProperties]);

        cgroupFiles.set(`/sys/fs/cgroup${userSlice}/memory.max`, String(8 * GiB));
        const shrunk = [
          `MemoryHigh=${Math.floor(6 * GiB * 0.85)}`,
          `MemoryMax=${6 * GiB}`,
          `MemorySwapMax=${GiB}`,
          "CPUQuota=250%",
        ];
        failingVerbs.add("set-property");
        yield* launch;
        failingVerbs.delete("set-property");
        yield* launch;
        yield* launch;
        expect(propertiesOf(calls)).toEqual([
          defaultProperties,
          shrunk,
          shrunk.slice(0, 2),
          shrunk,
        ]);

        cgroupFiles.set(`/sys/fs/cgroup${userSlice}/cpu.max`, "200000 100000");
        expect((yield* scope.resourceBudget)?.cpuQuotaPercent).toBe(150);
        expect(propertiesOf(calls).at(-1)).toEqual([...shrunk.slice(0, 3), "CPUQuota=150%"]);

        cgroupFiles.set(`/sys/fs/cgroup${userSlice}/memory.swap.max`, "0");
        yield* launch;
        expect(propertiesOf(calls).at(-1)).toEqual([
          "MemoryHigh=infinity",
          shrunk[1],
          "MemorySwapMax=0",
          "CPUQuota=150%",
        ]);

        env.T3CODE_AGENT_CPU_QUOTA = "Infinity";
        env.T3CODE_AGENT_MEMORY_MAX = "4G";
        expect((yield* scope.resourceBudget)?.cpuQuotaPercent).toBe("infinity");
        expect(propertiesOf(calls).at(-1)).toEqual([
          "MemoryHigh=infinity",
          `MemoryMax=${4 * GiB}`,
          "MemorySwapMax=0",
          "CPUQuota=",
        ]);
      }),
    ),
  );

  it.effect("logs slice memory, swap and pressure counters on an OOM kill", () => {
    const messages: Array<unknown> = [];
    const logger = Logger.make(({ message }) => messages.push(message));
    return withFakeSystemd(({ scope, units, cgroupFiles }) =>
      Effect.gen(function* () {
        const launch = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const unit = unitOf(launch);
        const controlGroup = `/${agentSlice}`;
        units.set(agentSlice, { activeState: "active", result: "success", controlGroup });
        units.set(unit, { activeState: "failed", result: "oom-kill" });
        cgroupFiles.set(`/sys/fs/cgroup${controlGroup}/memory.current`, "4096\n");
        cgroupFiles.set(`/sys/fs/cgroup${controlGroup}/memory.swap.current`, "512\n");
        cgroupFiles.set(
          `/sys/fs/cgroup${controlGroup}/memory.events`,
          "low 0\nhigh 301\nmax 20\noom 3\noom_kill 2\n",
        );
        expect(yield* scope.oomKilled("a")).toBe(true);
        expect(yield* scope.oomKilled("a")).toBe(true);
        expect(messages).toContainEqual([
          "Agent scope was killed: out of memory",
          {
            threadId: "a",
            unit,
            slice: agentSlice,
            slicePressure: {
              memoryCurrentBytes: 4096,
              memorySwapCurrentBytes: 512,
              memoryEvents: { high: 301, max: 20, oom: 3, oom_kill: 2 },
            },
          },
        ]);
        expect(
          messages.flat().filter((message) => message === "Agent scope was killed: out of memory"),
        ).toHaveLength(1);
      }),
    ).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
  });

  it.effect("stops agents a killed server left before startup completes", () =>
    withFakeSystemd(
      ({ scope, calls, stateDir }) =>
        Effect.gen(function* () {
          expect(stopsOf(calls)).toEqual([["--user", "stop", ownedAgentSlice(stateDir)]]);
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          expect(sliceOf(agent)).toBe(ownedAgentSlice(stateDir));
          expect(agent.args).toContain("--property=TimeoutStopSec=10s");
          const terminal = yield* scope.wrap({
            command: "agent",
            args: [],
            name: "terminal",
            survivesRestart: true,
          });
          expect(sliceOf(terminal)).toBe("app-zxcz-agents.slice");
          expect(terminal.args).toContain("--property=OOMPolicy=stop");
          expect(stopsOf(calls)).toHaveLength(1);
        }),
      { leftovers: true },
    ),
  );

  it.effect("stops leftover agents from a legacy app-t3code-agents slice on upgrade", () =>
    withFakeSystemd(
      ({ calls, stateDir }) =>
        Effect.sync(() => {
          const legacySlice = ownedAgentSlice(stateDir).replace(/^app-zxcz-/, "app-t3code-");
          expect(ownedAgentSlice(stateDir)).toMatch(/^app-zxcz-agents-[0-9a-f]{12}\.slice$/);
          expect(stopsOf(calls)).toEqual([["--user", "stop", legacySlice]]);
        }),
      { legacyLeftovers: true },
    ),
  );

  it.effect("leaves the slice to another live server sharing this home", () =>
    withFakeSystemd(({ calls }) => Effect.sync(() => expect(stopsOf(calls)).toEqual([])), {
      leftovers: true,
      liveOwner: true,
    }),
  );

  it.effect("stops leftover processes only in an active agent scope", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
      Effect.gen(function* () {
        const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const unit = unitOf(agent);
        expect(agent.unit).toBe(unit);
        expect(unit).toMatch(/^zxcz-t-[0-9a-f-]+\.scope$/);

        yield* scope.stop("session-2.scope");
        expect(calls.some((args) => args.includes("session-2.scope"))).toBe(false);
        yield* scope.stop(unit);
        exitedAgent(units, cgroupRoot, unit, { populated: false, oomKills: 0 });
        yield* scope.stop(unit);
        exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 0 });
        units.get(unit)!.activeState = "deactivating";
        yield* scope.stop(unit);
        expect(stopsOf(calls)).toEqual([]);

        units.get(unit)!.activeState = "active";
        yield* scope.stop(unit);
        expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", unit]]);
        expect(yield* scope.oomKilled("a")).toBe(false);

        const legacyUnit = "t3code-codex-legacy12.scope";
        exitedAgent(units, cgroupRoot, legacyUnit, { populated: true, oomKills: 0 });
        yield* scope.stop(legacyUnit);
        expect(stopsOf(calls)).toEqual([
          ["--user", "stop", "--no-block", unit],
          ["--user", "stop", "--no-block", legacyUnit],
        ]);
      }),
    ),
  );

  it.effect.each([true, false])(
    "cleans up an OOM exit without losing its diagnosis (OOMPolicy=%s)",
    (oomPolicy) =>
      withFakeSystemd(
        ({ scope, units, calls, cgroupRoot }) =>
          Effect.gen(function* () {
            const agent = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "t",
              threadId: "a",
            });
            const unit = unitOf(agent);
            exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: undefined });
            yield* scope.stop(unit);
            expect(stopsOf(calls)).toEqual(
              oomPolicy ? [] : [["--user", "stop", "--no-block", unit]],
            );

            // The kernel records the kill before systemd records the OOM result.
            exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 1 });
            yield* scope.stop(unit);
            expect(stopsOf(calls)).toHaveLength(oomPolicy ? 0 : 2);

            if (oomPolicy) {
              units.set(unit, { activeState: "failed", result: "oom-kill" });
              expect(yield* scope.oomKilled("a")).toBe(true);
              units.delete(unit);
              expect(yield* scope.oomKilled("a")).toBe(true);
            }
          }),
        { oomPolicy },
      ),
  );

  it.effect("stops a shared Codex scope after a tool in it was OOM-killed", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
      Effect.gen(function* () {
        const unit = unitOf(yield* launchCodex(scope, "a"));
        exitedAgent(units, cgroupRoot, unit, {
          populated: true,
          oomKills: 1,
          oomPolicy: "continue",
        });
        yield* scope.stop(unit);
        expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", unit]]);
      }),
    ),
  );

  it.effect("reports failed daemon cleanup without failing session teardown", () => {
    const warnings: Array<unknown> = [];
    const logger = Logger.make(({ message }) => {
      warnings.push(message);
    });
    return withFakeSystemd(
      ({ scope, units, cgroupRoot }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          exitedAgent(units, cgroupRoot, unitOf(agent), { populated: true, oomKills: 0 });
          yield* scope.stop(unitOf(agent));
          expect(warnings.flat()).toContain("Could not stop an exited agent's scope; retrying");
        }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false }))),
      { stopFails: true },
    );
  });

  it.effect("leaves a quiet slice alone", () =>
    withFakeSystemd(({ scope, calls }) =>
      Effect.gen(function* () {
        yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        expect(calls.filter(([, verb]) => verb === "stop")).toEqual([]);
      }),
    ),
  );
});
