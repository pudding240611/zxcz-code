// @effect-diagnostics nodeBuiltinImport:off -- synchronous cgroup v2 probe runs outside Effect for Vite/CLI startup.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

const GiB = 1024 ** 3;
const CGROUP_ROOT = "/sys/fs/cgroup";

export interface HostResourceProbe {
  readonly platform: NodeJS.Platform;
  readonly hostTotalMemoryBytes: number;
  readonly processAvailableMemoryBytes: number;
  readonly hostCpuCores: number;
  readonly readFileSync: (filePath: string) => string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface HostResourceBudget {
  readonly effectiveCpuCores: number;
  readonly memoryCeilingBytes: number;
  readonly memoryHeadroomBytes: number;
  readonly isConstrained: boolean;
  readonly stepConcurrency: number;
  readonly vitestMaxWorkers: number;
  readonly typecheckConcurrency: number;
  readonly knipParallel: boolean;
  readonly stagedSerial: boolean;
}

function readPositiveInt(value: string | undefined): number | undefined {
  const digits = value?.trim();
  if (digits === undefined || !/^\d+$/.test(digits)) return undefined;
  const parsed = Number(digits);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function readCpuQuotaCores(value: string | undefined): number | undefined {
  const [quota, period] = value?.trim().split(/\s+/) ?? [];
  const quotaUs = readPositiveInt(quota);
  const periodUs = readPositiveInt(period);
  return quotaUs && periodUs ? quotaUs / periodUs : undefined;
}

function readTextSync(filePath: string): string | undefined {
  try {
    return NodeFS.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Computes effective CPU and memory budgets honoring all Linux cgroup v2 ancestors
 * (including agent slices and `memory.high` throttling thresholds), not just host totals.
 */
export function computeHostResourceBudget(probe: HostResourceProbe): HostResourceBudget {
  const {
    platform,
    hostTotalMemoryBytes,
    processAvailableMemoryBytes,
    hostCpuCores,
    readFileSync,
    env,
  } = probe;

  let effectiveCpuCores = Math.max(1, hostCpuCores);
  let memoryCeilingBytes = Math.max(1, hostTotalMemoryBytes);
  // macOS counts file cache as used, so availableMemory() under-reports real headroom there.
  let memoryHeadroomBytes =
    platform === "darwin"
      ? memoryCeilingBytes
      : Math.min(memoryCeilingBytes, Math.max(0, processAvailableMemoryBytes));

  if (platform === "linux") {
    const selfCgroup = readFileSync("/proc/self/cgroup");
    const cgroupPath = /^0::(\/[^\r\n]*)\r?$/m.exec(selfCgroup ?? "")?.[1];
    if (cgroupPath !== undefined) {
      const ancestors = [CGROUP_ROOT];
      for (const component of cgroupPath.split("/").filter(Boolean)) {
        if (component === "." || component === "..") continue;
        ancestors.push(`${ancestors.at(-1)}/${component}`);
      }
      for (const ancestor of ancestors) {
        const maxBytes = readPositiveInt(readFileSync(`${ancestor}/memory.max`));
        const highBytes = readPositiveInt(readFileSync(`${ancestor}/memory.high`));
        const currentBytes = readPositiveInt(readFileSync(`${ancestor}/memory.current`));
        const cpuCores = readCpuQuotaCores(readFileSync(`${ancestor}/cpu.max`));

        if (cpuCores !== undefined && cpuCores > 0) {
          effectiveCpuCores = Math.min(effectiveCpuCores, cpuCores);
        }

        const ancestorLimit = Math.min(maxBytes ?? Infinity, highBytes ?? Infinity);
        if (Number.isFinite(ancestorLimit)) {
          memoryCeilingBytes = Math.min(memoryCeilingBytes, ancestorLimit);
          if (currentBytes !== undefined) {
            memoryHeadroomBytes = Math.min(
              memoryHeadroomBytes,
              Math.max(0, ancestorLimit - currentBytes),
            );
          } else {
            memoryHeadroomBytes = Math.min(memoryHeadroomBytes, ancestorLimit);
          }
        }
      }
    }
  }

  const isConstrained =
    effectiveCpuCores <= 4 || memoryCeilingBytes <= 16 * GiB || memoryHeadroomBytes <= 10 * GiB;
  const stepConcurrency = Math.max(
    1,
    Math.min(Math.floor(effectiveCpuCores / 2), Math.floor(memoryHeadroomBytes / (6 * GiB))),
  );
  const vitestMaxWorkers =
    memoryCeilingBytes <= 12 * GiB || memoryHeadroomBytes < 10 * GiB || effectiveCpuCores <= 3
      ? 1
      : Math.max(
          1,
          Math.min(Math.floor(effectiveCpuCores / 2), Math.floor(memoryHeadroomBytes / (4 * GiB))),
        );
  const rawTypecheckConcurrency = [
    env?.ZXCZ_TYPECHECK_CONCURRENCY,
    env?.T3CODE_TYPECHECK_CONCURRENCY,
  ].find((value) => value !== undefined && value.trim() !== "");
  const envTypecheckConcurrency = readPositiveInt(rawTypecheckConcurrency);
  // effect-tsgo is Go-native with much lower memory pressure than V8 workers, so 2.5+ core hosts
  // with >= 6 GiB headroom can safely run 2 packages in parallel.
  const typecheckConcurrency =
    envTypecheckConcurrency !== undefined && envTypecheckConcurrency >= 1
      ? envTypecheckConcurrency
      : Math.max(
          1,
          Math.min(
            4,
            Math.max(1, Math.floor(effectiveCpuCores * 0.8)),
            Math.floor(memoryHeadroomBytes / (3 * GiB)),
          ),
        );
  const knipParallel =
    !isConstrained &&
    effectiveCpuCores >= 6 &&
    memoryCeilingBytes >= 16 * GiB &&
    memoryHeadroomBytes >= 10 * GiB;
  const stagedSerial = isConstrained;

  return {
    effectiveCpuCores,
    memoryCeilingBytes,
    memoryHeadroomBytes,
    isConstrained,
    stepConcurrency,
    vitestMaxWorkers,
    typecheckConcurrency,
    knipParallel,
    stagedSerial,
  };
}

export function detectHostResourceBudget(
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Synchronous build/test config helper runs outside an Effect runtime; tests call computeHostResourceBudget directly.
  platform: NodeJS.Platform = NodeOS.platform(),
): HostResourceBudget {
  return computeHostResourceBudget({
    platform,
    hostTotalMemoryBytes: NodeOS.totalmem(),
    processAvailableMemoryBytes: process.availableMemory(),
    hostCpuCores: NodeOS.availableParallelism(),
    readFileSync: readTextSync,
    env: process.env,
  });
}
