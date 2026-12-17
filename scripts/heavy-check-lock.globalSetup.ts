// @effect-diagnostics nodeBuiltinImport:off -- Vitest global setup runs without an Effect runtime.
// Vitest global setup: queue broad and browser test runs behind other worktrees' heavy checks.
import * as NodePath from "node:path";
import type { TestProject } from "vite-plus/test/node";
import { acquireHeavyCheckLock } from "./lib/heavy-check-lock.ts";
import { pruneOrphanedVitestCache } from "./lib/vitest-cache-gc.ts";

// These suites exercise small, pure planning helpers. A .test.ts suffix alone does not
// distinguish a cheap unit test from a server, browser, or subprocess fixture.
const LIGHTWEIGHT_UNIT_FILES = new Set([
  "scripts/lib/build-target-arch.test.ts",
  "scripts/lib/dev-memory-limit.test.ts",
  "scripts/lib/vitest-projects.test.ts",
]);

export function lightweightVitestTarget(
  argv: ReadonlyArray<string>,
  inRepoRoot: boolean,
  ci: boolean,
): string | undefined {
  if (!inRepoRoot || ci || argv[0] !== "run") return undefined;
  let workerCountSeen = false;
  let target: string | undefined;
  for (let index = 1; index < argv.length; index++) {
    const token = argv[index]!;
    if (!workerCountSeen && (token === "--maxWorkers" || token === "--maxWorkers=1")) {
      if (token === "--maxWorkers" && argv[++index] !== "1") return undefined;
      workerCountSeen = true;
    } else if (target === undefined && LIGHTWEIGHT_UNIT_FILES.has(token)) {
      target = token;
    } else {
      return undefined;
    }
  }
  return workerCountSeen ? target : undefined;
}

export function hasOnlyExpectedTest(
  expected: string,
  specs: ReadonlyArray<{ readonly moduleId: string; readonly pool: string }>,
): boolean {
  const [test] = specs;
  return specs.length === 1 && test?.moduleId === expected && test.pool !== "browser";
}

export default async function setup(project: TestProject) {
  const repoRoot = NodePath.resolve(import.meta.dirname, "..");
  const target = lightweightVitestTarget(
    process.argv.slice(2),
    process.cwd() === repoRoot,
    Boolean(process.env.CI),
  );
  if (target !== undefined && !project.config.browser.enabled) {
    try {
      // Vitest applies substring filters. Confirm the actual selection cannot include other files.
      const specs = await project.vitest.globTestSpecifications([target]);
      if (hasOnlyExpectedTest(NodePath.resolve(repoRoot, target), specs)) return;
    } catch {
      // If the test selection cannot be determined, retain the lock.
    }
  }
  const release = await acquireHeavyCheckLock("vitest");
  try {
    pruneOrphanedVitestCache(NodePath.join(repoRoot, "node_modules", ".vitest-cache"));
  } catch {
    // Cache GC is best-effort and never blocks test runs.
  }
  return release;
}
