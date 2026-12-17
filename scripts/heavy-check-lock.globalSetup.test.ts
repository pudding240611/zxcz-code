import { describe, expect, it } from "vite-plus/test";
import { hasOnlyExpectedTest, lightweightVitestTarget } from "./heavy-check-lock.globalSetup.ts";

const testPath = "scripts/lib/vitest-projects.test.ts";
describe("lightweightVitestTarget", () => {
  it.each([
    ["run", "--maxWorkers", "1", testPath],
    ["run", "--maxWorkers=1", testPath],
    ["run", "scripts/lib/build-target-arch.test.ts", "--maxWorkers", "1"],
    ["run", "--maxWorkers=1", "scripts/lib/dev-memory-limit.test.ts"],
  ])("recognizes the explicit one-worker unit form: %j", (...argv) => {
    expect(lightweightVitestTarget(argv, true, false)).toBe(
      argv.find((arg) => arg.endsWith(".test.ts")),
    );
  });

  it.each(
    [
      [],
      ["run"],
      ["watch", "--maxWorkers=1", testPath],
      ["run", testPath],
      ["run", "--maxWorkers=2", testPath],
      ["run", "--maxWorkers=1", "--maxWorkers=2", testPath],
      ["run", "--maxWorkers=1", testPath, "scripts/lib/dev-memory-limit.test.ts"],
      ["run", "--maxWorkers=1", "scripts/lib/*.test.ts"],
      ["run", "--maxWorkers=1", "apps/web/src/Chat.browser.test.ts"],
      ["run", "--maxWorkers=1", "scripts/lib/cached-tests.test.ts"],
      ["run", "--maxWorkers=1", testPath, "--project", "browser"],
      ["run", "--maxWorkers=1", "--browser", testPath],
      ["run", "--maxWorkers=1", "vitest-projects.test.ts"],
    ].map((argv) => ({ argv })),
  )("requires the lock for $argv", ({ argv }) => {
    expect(lightweightVitestTarget(argv, true, false)).toBeUndefined();
  });

  it("keeps the lock in other working directories and CI", () => {
    const argv = ["run", "--maxWorkers=1", testPath];
    expect(lightweightVitestTarget(argv, false, false)).toBeUndefined();
    expect(lightweightVitestTarget(argv, true, true)).toBeUndefined();
  });
});

it("requires a single exact non-browser result from the Vitest filter", () => {
  const expected = "/repo/scripts/lib/vitest-projects.test.ts";
  const unit = { moduleId: expected, pool: "forks" };
  const collision = { moduleId: expected + "x", pool: "forks" };
  expect(hasOnlyExpectedTest(expected, [unit])).toBe(true);
  expect(hasOnlyExpectedTest(expected, [unit, collision])).toBe(false);
  expect(hasOnlyExpectedTest(expected, [collision])).toBe(false);
  expect(hasOnlyExpectedTest(expected, [{ ...unit, pool: "browser" }])).toBe(false);
  expect(hasOnlyExpectedTest(expected, [])).toBe(false);
});
