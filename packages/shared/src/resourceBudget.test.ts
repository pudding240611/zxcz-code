import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { agentResourceLimits, probeResourceBudget } from "./resourceBudget.ts";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const userSlice = "/user.slice/user-1000.slice";
const appSlice = `${userSlice}/user@1000.service/app.slice`;
const cgroupRoot = "/sys/fs/cgroup";

function probe({
  platform = "linux",
  hostMemoryBytes = 24 * GiB,
  hostCpuCores = 4,
  cgroup = `0::${appSlice}/t3code.service\n`,
  meminfo = `SwapTotal: ${(2 * GiB) / 1024} kB\n`,
  files = {},
}: {
  platform?: NodeJS.Platform;
  hostMemoryBytes?: number;
  hostCpuCores?: number;
  cgroup?: string;
  meminfo?: string;
  files?: Record<string, string>;
} = {}) {
  const contents: Record<string, string> = {
    "/proc/self/cgroup": cgroup,
    "/proc/meminfo": meminfo,
    ...files,
  };
  return probeResourceBudget({
    platform,
    hostMemoryBytes,
    hostCpuCores,
    readFile: (path) => Effect.succeed(contents[path]),
  });
}

describe("probeResourceBudget", () => {
  it.effect("uses the smallest limits from root, user and app cgroups", () =>
    Effect.gen(function* () {
      const budget = yield* probe({
        files: {
          [`${cgroupRoot}/memory.max`]: String(20 * GiB),
          [`${cgroupRoot}/cpu.max`]: "max 100000",
          [`${cgroupRoot}${userSlice}/memory.max`]: String(12 * GiB),
          [`${cgroupRoot}${userSlice}/cpu.max`]: "300000 100000",
          [`${cgroupRoot}${appSlice}/memory.max`]: "max",
          [`${cgroupRoot}${appSlice}/memory.high`]: String(10 * GiB),
          [`${cgroupRoot}${appSlice}/cpu.max`]: "275000 100000",
          [`${cgroupRoot}${appSlice}/memory.swap.max`]: String(768 * MiB),
        },
      });
      assert.deepEqual(budget, {
        hostMemoryBytes: 24 * GiB,
        hostCpuCores: 4,
        effectiveMemoryBytes: 10 * GiB,
        effectiveCpuCores: 2.75,
        effectiveSwapBytes: 768 * MiB,
        hasSwap: true,
        cgroupPath: `${appSlice}/t3code.service`,
      });
      assert.equal(agentResourceLimits(budget, {}).limits.cpuQuotaPercent, 225);
    }),
  );

  it.effect.each([
    "app-zxcz.slice/app-zxcz-agents.slice/zxcz-codex-123.scope",
    "app-zxcz-agents-123.slice/zxcz-codex-123.scope",
    "zxcz-codex-123.scope",
    "app-t3code.slice/app-t3code-agents.slice/t3code-codex-123.scope",
    "app-t3code-agents-123.slice/t3code-codex-123.scope",
    "t3code-codex-123.scope",
  ])("skips %s and everything inside it", (agentPath) =>
    Effect.gen(function* () {
      const firstComponent = agentPath.split("/")[0];
      const ignored = `${cgroupRoot}${appSlice}/${firstComponent}`;
      const budget = yield* probe({
        cgroup: `2:devices:/legacy\n0::${appSlice}/${agentPath}\n`,
        files: {
          [`${cgroupRoot}${userSlice}/memory.max`]: String(12 * GiB),
          [`${cgroupRoot}${userSlice}/cpu.max`]: "300000 100000",
          [`${ignored}/memory.max`]: String(GiB),
          [`${ignored}/memory.swap.max`]: "0",
          [`${ignored}/cpu.max`]: "50000 100000",
        },
      });
      const memoryMaxBytes = 12 * GiB - Math.floor(12 * GiB * 0.22);
      assert.deepEqual(agentResourceLimits(budget, {}).limits, {
        effectiveCpuCores: 3,
        cpuQuotaPercent: 250,
        memoryMaxBytes,
        memoryHighBytes: Math.floor(memoryMaxBytes * 0.85),
        memorySwapMaxBytes: GiB,
      });
    }),
  );

  it.effect.each(["darwin", "win32"] as const)("uses host totals on %s", (platform) =>
    Effect.gen(function* () {
      const budget = yield* probeResourceBudget({
        platform,
        hostMemoryBytes: 24 * GiB,
        hostCpuCores: 4,
        readFile: () => Effect.die("Non-Linux probes must avoid procfs"),
      });
      assert.equal(budget.effectiveMemoryBytes, 24 * GiB);
      assert.equal(budget.effectiveCpuCores, 4);
      assert.equal(budget.effectiveSwapBytes, 0);
    }),
  );

  it.effect("falls back to host totals on legacy or unconstrained Linux", () =>
    Effect.gen(function* () {
      for (const cgroup of ["2:memory:/legacy\n", "0::/\n"]) {
        const budget = yield* probe({ cgroup });
        assert.equal(budget.effectiveMemoryBytes, 24 * GiB);
        assert.equal(budget.effectiveSwapBytes, 2 * GiB);
        assert.equal(agentResourceLimits(budget, {}).limits.cpuQuotaPercent, 350);
      }
    }),
  );

  it.effect("honors limits at a cgroup namespace root", () =>
    Effect.gen(function* () {
      const budget = yield* probe({
        cgroup: "0::/\n",
        files: {
          [`${cgroupRoot}/memory.high`]: String(4 * GiB),
          [`${cgroupRoot}/cpu.max`]: "100000 100000",
        },
      });
      assert.equal(budget.effectiveMemoryBytes, 4 * GiB);
      assert.equal(budget.effectiveCpuCores, 1);
    }),
  );
});

describe("agentResourceLimits", () => {
  it.effect("reserves 1.2 GiB on a 2-core 4 GiB VM and keeps a 512 MiB floor on a tiny VM", () =>
    Effect.gen(function* () {
      const host = yield* probe({ hostMemoryBytes: 4 * GiB, hostCpuCores: 2 });
      const memoryMaxBytes = 4 * GiB - Math.round(1.2 * GiB);
      assert.deepEqual(agentResourceLimits(host, {}).limits, {
        effectiveCpuCores: 2,
        cpuQuotaPercent: 150,
        memoryMaxBytes,
        memoryHighBytes: Math.floor(memoryMaxBytes * 0.85),
        memorySwapMaxBytes: Math.floor(4 * GiB * 0.15),
      });

      const tiny = yield* probe({ hostMemoryBytes: 768 * MiB, hostCpuCores: 1 });
      const limits = agentResourceLimits(tiny, {}).limits;
      assert.equal(limits.memoryMaxBytes, 512 * MiB);
      assert.equal(limits.memoryHighBytes, 512 * MiB - 1);
      assert.equal(limits.cpuQuotaPercent, 50);
    }),
  );

  it.effect("disables automatic memory throttling when swap is unavailable", () =>
    Effect.gen(function* () {
      const zeroHostSwap = yield* probe({ meminfo: "SwapTotal:    0 kB\n" });
      const zeroSliceSwap = yield* probe({
        files: { [`${cgroupRoot}${userSlice}/memory.swap.max`]: "0" },
      });
      for (const budget of [zeroHostSwap, zeroSliceSwap]) {
        const { limits } = agentResourceLimits(budget, {});
        assert.isFalse(budget.hasSwap);
        assert.equal(budget.effectiveSwapBytes, 0);
        assert.equal(limits.memoryHighBytes, "infinity");
        assert.equal(limits.memorySwapMaxBytes, 0);
      }
    }),
  );

  it.effect("keeps a bounded swap allowance when SwapTotal is unreadable", () =>
    Effect.gen(function* () {
      const budget = yield* probeResourceBudget({
        platform: "linux",
        hostMemoryBytes: 24 * GiB,
        hostCpuCores: 4,
        readFile: () => Effect.undefined,
      });
      const { limits } = agentResourceLimits(budget, {});
      assert.equal(limits.memorySwapMaxBytes, GiB);
      assert.isNumber(limits.memoryHighBytes);
    }),
  );

  it.effect("accepts byte sizes and CPU percentages with explicit zero or infinity", () =>
    Effect.gen(function* () {
      const budget = yield* probe();
      for (const value of [" 8g ", "8192M", "8589934592"]) {
        const { limits, invalidOverrides } = agentResourceLimits(budget, {
          T3CODE_AGENT_MEMORY_MAX: value,
          T3CODE_AGENT_MEMORY_HIGH: "6G",
          T3CODE_AGENT_SWAP_MAX: "0",
          T3CODE_AGENT_CPU_QUOTA: "250.25%",
        });
        assert.deepEqual(invalidOverrides, {});
        assert.deepEqual(limits, {
          effectiveCpuCores: 4,
          memoryMaxBytes: 8 * GiB,
          memoryHighBytes: 6 * GiB,
          memorySwapMaxBytes: 0,
          cpuQuotaPercent: 250.25,
        });
      }
      const { limits } = agentResourceLimits(budget, {
        T3CODE_AGENT_MEMORY_MAX: "0",
        T3CODE_AGENT_MEMORY_HIGH: "Infinity",
        T3CODE_AGENT_SWAP_MAX: "INFINITY",
        T3CODE_AGENT_CPU_QUOTA: "infinity",
      });
      assert.deepEqual(limits, {
        effectiveCpuCores: 4,
        memoryMaxBytes: 0,
        memoryHighBytes: "infinity",
        memorySwapMaxBytes: "infinity",
        cpuQuotaPercent: "infinity",
      });
    }),
  );

  it.effect("prefers nonblank ZXCZ_AGENT_* overrides and falls back when blank", () =>
    Effect.gen(function* () {
      const budget = yield* probe();
      const { limits, overrides, invalidOverrides } = agentResourceLimits(budget, {
        ZXCZ_AGENT_MEMORY_MAX: "4G",
        T3CODE_AGENT_MEMORY_MAX: "8G",
        ZXCZ_AGENT_MEMORY_HIGH: "  ",
        T3CODE_AGENT_MEMORY_HIGH: "3G",
        ZXCZ_AGENT_SWAP_MAX: "256M",
        T3CODE_AGENT_SWAP_MAX: "0",
        ZXCZ_AGENT_CPU_QUOTA: "",
        T3CODE_AGENT_CPU_QUOTA: "175%",
      });
      assert.deepEqual(invalidOverrides, {});
      assert.deepEqual(overrides, {
        ZXCZ_AGENT_MEMORY_MAX: 4 * GiB,
        T3CODE_AGENT_MEMORY_HIGH: 3 * GiB,
        ZXCZ_AGENT_SWAP_MAX: 256 * MiB,
        T3CODE_AGENT_CPU_QUOTA: 175,
      });
      assert.deepEqual(limits, {
        effectiveCpuCores: 4,
        memoryMaxBytes: 4 * GiB,
        memoryHighBytes: 3 * GiB,
        memorySwapMaxBytes: 256 * MiB,
        cpuQuotaPercent: 175,
      });

      const invalidPrimary = agentResourceLimits(budget, {
        ZXCZ_AGENT_MEMORY_MAX: "8GB",
        T3CODE_AGENT_MEMORY_MAX: "4G",
      });
      assert.equal(
        invalidPrimary.limits.memoryMaxBytes,
        agentResourceLimits(budget, {}).limits.memoryMaxBytes,
      );
      assert.deepEqual(invalidPrimary.overrides, {});
      assert.deepEqual(invalidPrimary.invalidOverrides, { ZXCZ_AGENT_MEMORY_MAX: "8GB" });
    }),
  );

  it.effect("ignores malformed or out-of-range overrides", () =>
    Effect.gen(function* () {
      const budget = yield* probe();
      const invalid = {
        T3CODE_AGENT_MEMORY_MAX: "8GB",
        T3CODE_AGENT_MEMORY_HIGH: "-1",
        T3CODE_AGENT_SWAP_MAX: "9999999999999999G",
        T3CODE_AGENT_CPU_QUOTA: "0%",
      };
      const { limits, overrides, invalidOverrides } = agentResourceLimits(budget, invalid);
      assert.deepEqual(limits, agentResourceLimits(budget, {}).limits);
      assert.deepEqual(overrides, {});
      assert.deepEqual(invalidOverrides, invalid);
    }),
  );
});
