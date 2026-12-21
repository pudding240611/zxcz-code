import { assert, describe, it } from "@effect/vitest";

import { computeHostResourceBudget } from "./host-resource-budget.ts";

const GiB = 1024 ** 3;
const CGROUP_ROOT = "/sys/fs/cgroup";

describe("computeHostResourceBudget", () => {
  it("honors nested agent cgroup memory.high, memory.current, and cpu.max on Linux", () => {
    const userSlice = "/user.slice/user-1005.slice";
    const agentSlice = `${userSlice}/user@1005.service/app.slice/app-t3code.slice/app-t3code-agents.slice`;
    const scope = `${agentSlice}/t3code-acp-1.scope`;
    const files: Record<string, string> = {
      "/proc/self/cgroup": `0::${scope}\n`,
      [`${CGROUP_ROOT}${userSlice}/memory.max`]: String(15 * GiB),
      [`${CGROUP_ROOT}${userSlice}/memory.high`]: String(14 * GiB),
      [`${CGROUP_ROOT}${userSlice}/memory.current`]: String(4 * GiB),
      [`${CGROUP_ROOT}${userSlice}/cpu.max`]: "300000 100000",
      [`${CGROUP_ROOT}${agentSlice}/memory.max`]: String(11 * GiB),
      [`${CGROUP_ROOT}${agentSlice}/memory.high`]: String(9 * GiB),
      [`${CGROUP_ROOT}${agentSlice}/memory.current`]: String(2 * GiB),
      [`${CGROUP_ROOT}${agentSlice}/cpu.max`]: "250000 100000",
    };

    const budget = computeHostResourceBudget({
      platform: "linux",
      hostTotalMemoryBytes: 24 * GiB,
      // Mirrors Node reporting host available memory despite a tighter nested cgroup limit.
      processAvailableMemoryBytes: 17 * GiB,
      hostCpuCores: 4,
      readFileSync: (filePath) => files[filePath],
    });

    assert.equal(budget.effectiveCpuCores, 2.5);
    assert.equal(budget.memoryCeilingBytes, 9 * GiB);
    assert.equal(budget.memoryHeadroomBytes, 7 * GiB);
    assert.isTrue(budget.isConstrained);
    assert.equal(budget.stepConcurrency, 1);
    assert.equal(budget.vitestMaxWorkers, 1);
    assert.equal(budget.typecheckConcurrency, 2);
    assert.isFalse(budget.knipParallel);
    assert.isTrue(budget.stagedSerial);
  });

  it("caps typecheckConcurrency at 1 on tight memory and honors T3CODE_TYPECHECK_CONCURRENCY", () => {
    const tight = computeHostResourceBudget({
      platform: "linux",
      hostTotalMemoryBytes: 8 * GiB,
      processAvailableMemoryBytes: 4 * GiB,
      hostCpuCores: 4,
      readFileSync: () => undefined,
    });
    assert.equal(tight.typecheckConcurrency, 1);

    const probe = {
      platform: "linux",
      hostTotalMemoryBytes: 8 * GiB,
      processAvailableMemoryBytes: 4 * GiB,
      hostCpuCores: 4,
      readFileSync: () => undefined,
    } as const;
    assert.equal(
      computeHostResourceBudget({ ...probe, env: { T3CODE_TYPECHECK_CONCURRENCY: "3" } })
        .typecheckConcurrency,
      3,
    );
    assert.equal(
      computeHostResourceBudget({
        ...probe,
        env: { ZXCZ_TYPECHECK_CONCURRENCY: "4", T3CODE_TYPECHECK_CONCURRENCY: "3" },
      }).typecheckConcurrency,
      4,
    );
    assert.equal(
      computeHostResourceBudget({
        ...probe,
        env: { ZXCZ_TYPECHECK_CONCURRENCY: " \t ", T3CODE_TYPECHECK_CONCURRENCY: "3" },
      }).typecheckConcurrency,
      3,
    );
  });

  it("keeps full parallel budgets on unconstrained hosts", () => {
    const budget = computeHostResourceBudget({
      platform: "linux",
      hostTotalMemoryBytes: 64 * GiB,
      processAvailableMemoryBytes: 48 * GiB,
      hostCpuCores: 16,
      readFileSync: (filePath) => (filePath === "/proc/self/cgroup" ? "0::/\n" : undefined),
    });

    assert.equal(budget.effectiveCpuCores, 16);
    assert.equal(budget.memoryCeilingBytes, 64 * GiB);
    assert.equal(budget.memoryHeadroomBytes, 48 * GiB);
    assert.isFalse(budget.isConstrained);
    assert.equal(budget.stepConcurrency, 8);
    assert.equal(budget.vitestMaxWorkers, 8);
    assert.equal(budget.typecheckConcurrency, 4);
    assert.isTrue(budget.knipParallel);
    assert.isFalse(budget.stagedSerial);
  });

  it("uses total host memory on macOS instead of low process.availableMemory", () => {
    const budget = computeHostResourceBudget({
      platform: "darwin",
      hostTotalMemoryBytes: 32 * GiB,
      processAvailableMemoryBytes: 3 * GiB,
      hostCpuCores: 10,
      readFileSync: () => undefined,
    });

    assert.equal(budget.memoryCeilingBytes, 32 * GiB);
    assert.equal(budget.memoryHeadroomBytes, 32 * GiB);
    assert.isFalse(budget.isConstrained);
    assert.equal(budget.stepConcurrency, 5);
    assert.equal(budget.vitestMaxWorkers, 5);
    assert.equal(budget.typecheckConcurrency, 4);
    assert.isTrue(budget.knipParallel);
    assert.isFalse(budget.stagedSerial);
  });
});
