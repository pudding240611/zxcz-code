import { assert, describe, it } from "@effect/vitest";

import { selectVitestProjects } from "./vitest-projects.ts";

const TEST_CONFIG_PACKAGES = [
  "apps/desktop",
  "apps/mobile",
  "apps/server",
  "apps/web",
  "packages/client-runtime",
];

const existing = new Set([
  "/repo/apps/server/src/ws.test.ts",
  "/repo/apps/web/src/App.test.tsx",
  "/repo/packages/shared/src/semver.test.ts",
  "/repo/packages/contracts/src/rpc.test.ts",
  "/repo/packages/source-control-github/src/client.test.ts",
  "/repo/native/kde-snap-shot/tests/sample.test.ts",
  "/repo/scripts/check-changed.test.ts",
  "/repo/packages",
]);

const select = (argv: ReadonlyArray<string>, env?: Record<string, string>) =>
  selectVitestProjects({
    argv,
    rootDir: "/repo",
    testConfigPackages: TEST_CONFIG_PACKAGES,
    pathExists: (absPath) => existing.has(absPath),
    ...(env ? { env } : {}),
  });

describe("selectVitestProjects", () => {
  it("loads only the targeted app project for a server test file", () => {
    assert.deepStrictEqual(select(["run", "--maxWorkers", "1", "apps/server/src/ws.test.ts"]), {
      packages: ["apps/server"],
      includeRoot: false,
      rootIsolateFalse: false,
    });
  });

  it("loads only root with isolate:false for pure non-isolated packages", () => {
    assert.deepStrictEqual(
      select([
        "run",
        "-t",
        "apps/server",
        "packages/shared/src/semver.test.ts:42",
        "packages/contracts/src/rpc.test.ts",
      ]),
      {
        packages: [],
        includeRoot: true,
        rootIsolateFalse: true,
      },
    );
  });

  it("keeps isolate enabled when a root test target is outside the non-isolated allowlist", () => {
    assert.deepStrictEqual(select(["run", "packages/source-control-github/src/client.test.ts"]), {
      packages: [],
      includeRoot: true,
      rootIsolateFalse: false,
    });
  });

  it("maps native/kde-snap-shot tests to apps/desktop", () => {
    assert.deepStrictEqual(select(["run", "native/kde-snap-shot/tests/sample.test.ts"]), {
      packages: ["apps/desktop"],
      includeRoot: false,
      rootIsolateFalse: false,
    });
  });

  it("falls back to all projects for substring filters, --project, or VITEST_FULL_PROJECTS=1", () => {
    const full = {
      packages: TEST_CONFIG_PACKAGES,
      includeRoot: true,
      rootIsolateFalse: false,
    };
    assert.deepStrictEqual(select(["run", "ThreadStop"]), full);
    assert.deepStrictEqual(select(["run", "--project", "unit", "apps/web/src/App.test.tsx"]), full);
    assert.deepStrictEqual(
      select(["run", "apps/server/src/ws.test.ts"], { VITEST_FULL_PROJECTS: "1" }),
      full,
    );
  });

  it("handles parent directories spanning package configs and root", () => {
    assert.deepStrictEqual(select(["run", "packages"]), {
      packages: ["packages/client-runtime"],
      includeRoot: true,
      rootIsolateFalse: false,
    });
  });
});
