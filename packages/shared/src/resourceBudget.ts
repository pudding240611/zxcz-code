import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { legacyT3CodeEnvName, zxczEnvName } from "./zxczEnv.ts";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const infinity = Schema.Literal("infinity");
const byteLimit = Schema.Union([Schema.Int, infinity]);

export const AgentResourceBudgetSummary = Schema.Struct({
  effectiveCpuCores: Schema.Number,
  memoryMaxBytes: byteLimit,
  memoryHighBytes: byteLimit,
  memorySwapMaxBytes: Schema.optional(byteLimit),
  cpuQuotaPercent: Schema.optional(Schema.Union([Schema.Number, infinity])),
});
export type AgentResourceBudgetSummary = typeof AgentResourceBudgetSummary.Type;

const CGROUP_ROOT = "/sys/fs/cgroup";
const AGENT_CGROUP =
  /^(?:app-(?:zxcz|t3code)\.slice|app-(?:zxcz|t3code)-agents.*\.slice|(?:zxcz|t3code)-.*\.scope)$/;

const readBytes = (value: string | undefined) => {
  const digits = value?.trim();
  if (digits === undefined || !/^\d+$/.test(digits)) return undefined;
  const bytes = Number(digits);
  return Number.isSafeInteger(bytes) ? bytes : undefined;
};

const readCpuCores = (value: string | undefined) => {
  const [quota, period] = value?.trim().split(/\s+/) ?? [];
  const quotaUs = readBytes(quota);
  const periodUs = readBytes(period);
  return quotaUs && periodUs ? quotaUs / periodUs : undefined;
};

export const probeResourceBudget = Effect.fnUntraced(function* (input: {
  readonly platform: NodeJS.Platform;
  readonly hostMemoryBytes: number;
  readonly hostCpuCores: number;
  readonly readFile: (path: string) => Effect.Effect<string | undefined>;
}) {
  const { hostMemoryBytes, hostCpuCores, readFile } = input;
  let effectiveMemoryBytes = hostMemoryBytes;
  let effectiveCpuCores = hostCpuCores;
  let effectiveSwapBytes = 0;
  let cgroupPath: string | undefined;

  if (input.platform === "linux") {
    const [selfCgroup, meminfo] = yield* Effect.all([
      readFile("/proc/self/cgroup"),
      readFile("/proc/meminfo"),
    ]);
    cgroupPath = /^0::(\/[^\r\n]*)\r?$/m.exec(selfCgroup ?? "")?.[1];
    // Keep MemoryHigh throttling if meminfo is unreadable, with the default swap cap.
    const swapKiB = readBytes(/^SwapTotal:[ \t]*(\d+)[ \t]+kB\b/m.exec(meminfo ?? "")?.[1]);
    effectiveSwapBytes = swapKiB === undefined ? GiB : swapKiB * 1024;

    if (cgroupPath !== undefined) {
      const ancestors = [CGROUP_ROOT];
      for (const component of cgroupPath.split("/").filter(Boolean)) {
        if (AGENT_CGROUP.test(component) || component === "." || component === "..") break;
        ancestors.push(`${ancestors.at(-1)}/${component}`);
      }
      for (const ancestor of ancestors) {
        const [max, high, swapMax, cpuMax] = yield* Effect.all(
          [
            readFile(`${ancestor}/memory.max`),
            readFile(`${ancestor}/memory.high`),
            readFile(`${ancestor}/memory.swap.max`),
            readFile(`${ancestor}/cpu.max`),
          ],
          { concurrency: 4 },
        );
        effectiveMemoryBytes = Math.min(
          effectiveMemoryBytes,
          readBytes(max) ?? Infinity,
          readBytes(high) ?? Infinity,
        );
        effectiveSwapBytes = Math.min(effectiveSwapBytes, readBytes(swapMax) ?? Infinity);
        effectiveCpuCores = Math.min(effectiveCpuCores, readCpuCores(cpuMax) ?? Infinity);
      }
    }
  }

  return {
    hostMemoryBytes,
    hostCpuCores,
    effectiveMemoryBytes,
    effectiveCpuCores,
    effectiveSwapBytes,
    hasSwap: effectiveSwapBytes > 0,
    cgroupPath,
  };
});

type ResourceBudget = Effect.Success<ReturnType<typeof probeResourceBudget>>;

const byteUnits = { K: 1024, M: MiB, G: GiB, T: 1024 ** 4, P: 1024 ** 5 } as const;

function parseByteLimit(value: string) {
  const size = value.trim().toUpperCase();
  if (size === "INFINITY") return "infinity";
  const match = /^(\d+(?:\.\d+)?)([KMGTP]?)$/.exec(size);
  if (match === null) return undefined;
  const unit = match[2] as keyof typeof byteUnits | "";
  const bytes = Math.floor(Number(match[1]) * (unit === "" ? 1 : byteUnits[unit]));
  return Number.isSafeInteger(bytes) ? bytes : undefined;
}

function parseCpuQuota(value: string) {
  const quota = value.trim().toLowerCase();
  if (quota === "infinity") return "infinity";
  if (!/^\d+(?:\.\d{1,2})?%$/.test(quota)) return undefined;
  const percent = Number(quota.slice(0, -1));
  return percent > 0 && Math.round(percent * 100) <= 2 ** 31 - 1 ? percent : undefined;
}

const overrideParsers = {
  AGENT_MEMORY_MAX: parseByteLimit,
  AGENT_MEMORY_HIGH: parseByteLimit,
  AGENT_SWAP_MAX: parseByteLimit,
  AGENT_CPU_QUOTA: parseCpuQuota,
} as const;

type OverrideSuffix = keyof typeof overrideParsers;
type OverrideEnvName = `ZXCZ_${OverrideSuffix}` | `T3CODE_${OverrideSuffix}`;

export function agentResourceLimits(budget: ResourceBudget, env: NodeJS.ProcessEnv) {
  const { effectiveMemoryBytes, effectiveCpuCores, effectiveSwapBytes, hasSwap } = budget;
  const parsedOverrides: Partial<Record<OverrideSuffix, number | "infinity">> = {};
  const overrides: Partial<Record<OverrideEnvName, number | "infinity">> = {};
  const invalidOverrides: Partial<Record<OverrideEnvName, string>> = {};
  for (const suffix of Object.keys(overrideParsers) as Array<OverrideSuffix>) {
    const zxczKey = zxczEnvName(suffix);
    const legacyKey = legacyT3CodeEnvName(suffix);
    const zxczValue = env[zxczKey];
    const legacyValue = env[legacyKey];
    let sourceKey: OverrideEnvName | undefined;
    let value: string | undefined;
    if (zxczValue !== undefined && zxczValue.trim() !== "") {
      sourceKey = zxczKey;
      value = zxczValue;
    } else if (legacyValue !== undefined && legacyValue.trim() !== "") {
      sourceKey = legacyKey;
      value = legacyValue;
    }
    if (sourceKey === undefined || value === undefined) continue;
    const parsed = overrideParsers[suffix](value);
    if (parsed === undefined) invalidOverrides[sourceKey] = value;
    else {
      parsedOverrides[suffix] = parsed;
      overrides[sourceKey] = parsed;
    }
  }

  const reserveBytes =
    effectiveMemoryBytes <= 4 * GiB
      ? Math.max(Math.round(1.2 * GiB), Math.floor(effectiveMemoryBytes * 0.25))
      : Math.max(2 * GiB, Math.floor(effectiveMemoryBytes * 0.22));
  const minimumForAgents =
    effectiveMemoryBytes <= 512 * MiB ? Math.ceil(effectiveMemoryBytes * 0.75) : 512 * MiB;
  const automaticMax = Math.max(minimumForAgents, effectiveMemoryBytes - reserveBytes);
  const memoryMaxBytes = parsedOverrides.AGENT_MEMORY_MAX ?? automaticMax;
  const memorySwapMaxBytes =
    parsedOverrides.AGENT_SWAP_MAX ??
    Math.min(GiB, Math.floor(effectiveMemoryBytes * 0.15), effectiveSwapBytes);
  const highCeiling = memoryMaxBytes === "infinity" ? automaticMax : memoryMaxBytes;
  const memoryHighBytes =
    parsedOverrides.AGENT_MEMORY_HIGH ??
    (hasSwap && memorySwapMaxBytes !== 0 && highCeiling > 0
      ? Math.min(highCeiling - 1, Math.max(512 * MiB, Math.floor(highCeiling * 0.85)))
      : "infinity");
  const cpuQuotaPercent =
    parsedOverrides.AGENT_CPU_QUOTA ?? Math.max(50, Math.round((effectiveCpuCores - 0.5) * 100));

  return {
    limits: {
      effectiveCpuCores,
      memoryMaxBytes,
      memoryHighBytes,
      memorySwapMaxBytes,
      cpuQuotaPercent,
    },
    overrides,
    invalidOverrides,
  };
}
