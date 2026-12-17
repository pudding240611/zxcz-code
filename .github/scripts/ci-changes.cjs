// Unknown paths run every job; recognized packages pull in their dependents.
// scripts/check-changed.ts shares these decisions so local checks match CI.
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "../..");

const INERT = [
  /^docs\//,
  /^\.(agents|cursor|vscode|devcontainer|macroscope|repos)\//,
  /^[^/]+\.md$/,
  /^LICENSE$/,
];

// Apple Silicon's native workflow owns these paths. The tooling under
// clients/macos/tools reads the TypeScript contracts, so keep the normal fallback for it.
function isStandaloneMacosPath(file) {
  return (
    file === ".github/workflows/native-macos-pr.yml" ||
    (/^clients\/macos\//.test(file) && !/^clients\/macos\/tools(?:\/|$)/.test(file))
  );
}

// Shared test setup and vendored mobile dependencies affect every package.
const RUNS_EVERYTHING = [
  /^packages\/shared\/src\/(HostProcess|testing\/(longTempDir|providerEnv|gitEnv|gitRepositoryEnv))\.ts$/,
  /^apps\/mobile\/deps\//,
];

// Includes cross-package reads absent from package.json dependencies.
const EXTRA_OWNERS = [
  // Vite configs and tsconfigs of these apps import scripts/lib directly.
  [/^scripts\/lib\//, ["@t3tools/desktop", "@t3tools/mobile", "@t3tools/web", "t3"]],
  // scripts/build-desktop-artifact.ts reads the GNOME extension manifest.
  [/^apps\/desktop\/gnome-extension\//, ["@t3tools/scripts"]],
  [/^native\/browser-secret\//, ["@t3tools/desktop"]],
  [/^native\/kde-snap-shot\//, ["@t3tools/desktop"]],
  [/^native\/libghostty-vt\//, ["@t3tools/web"]],
  // apps/server/src/cloud/ConnectReachability.test.ts checks the guide's headings.
  [/^docs\/user\/t3-connect-troubleshooting\.md$/, ["t3"]],
];
const RUST = /^native\/(resource-monitor|kde-snap-shot|hyprland-snap-shot)\//;

// These tests read other packages without declaring dependencies.
const TEST_ONLY_DEPS = {
  // Evals import the server's source to test its real model-facing text.
  "@t3tools/evals": ["t3"],
  "@t3tools/provider-pi": ["@t3tools/client-runtime"],
  "@t3tools/scripts": [
    "@t3tools/desktop",
    "@t3tools/mobile",
    "@t3tools/web",
    "t3",
    "@t3tools/provider-cursor",
  ],
};
// The server bundles the web build without importing it.
const BUILD_ONLY_DEPS = { t3: ["@t3tools/web"] };

const MOBILE_NATIVE =
  /^apps\/mobile\/.*\.(swift|kt|kts)$|^apps\/mobile\/(\.swiftlint\.yml|detekt\.yml|\.editorconfig|Brewfile)$|^scripts\/mobile-native-static-check\.ts$|^package\.json$|^\.github\/workflows\/ci\.yml$|^\.github\/scripts\/ci-changes\.cjs$|^\.github\/actions\/ci-changes\//;

// Startup, migration, settlement, and sidebar paths that decide whether an upgraded user's
// threads show after launch. Build runs scripts/smoke-desktop-app.ts for them, so they do not
// first fail in the release launch check.
const DESKTOP_LAUNCH = [
  /^apps\/desktop\/src\/((main|boot|compileCache|serverCompileCache)\.ts$|(app|backend|window)\/)/,
  /^apps\/desktop\/src\/electron\/(ElectronApp|ElectronProtocol|ElectronWindow)\.ts$/,
  /^apps\/web\/src\/((main|AppRoot|appInit)\.tsx|(bootstrap|router)\.ts)$/,
  /^apps\/web\/src\/.*sidebar/i,
  /^apps\/server\/src\/(bin|binMain|server|serverRuntimeStartup)\.ts$/,
  /^apps\/server\/src\/persistence\/Migrations/,
  /^apps\/server\/src\/orchestration-v2\/((ThreadSettlementService|ProjectionStore)\.ts$|legacy\/)/,
  /^packages\/contracts\/src\/settings\.ts$/,
  /^scripts\/(smoke-desktop-app\.ts|fixtures\/desktop-launch\/)/,
];

const OWN_TEST_JOB = new Set(["t3", "@t3tools/web", "@t3tools/monorepo"]);

// Packages for unused providers, unused source-control hosts, marketing, and evals.
// Core mode (local check:changed and PR CI) skips these unless directly modified.
const NON_CORE_PACKAGES = new Set([
  "@t3tools/marketing",
  "@t3tools/evals",
  "@t3tools/issue-tracker-linear",
  "@t3tools/provider-cursor",
  "@t3tools/provider-fx",
  "@t3tools/provider-grok",
  "@t3tools/provider-kiro",
  "@t3tools/provider-muse",
  "@t3tools/provider-opencode",
  "@t3tools/provider-pi",
  "@t3tools/source-control-azure-devops",
  "@t3tools/source-control-bitbucket",
  "@t3tools/source-control-cursor-origin",
  "@t3tools/source-control-forgejo",
  "@t3tools/source-control-gitcafe",
  "@t3tools/source-control-gitlab",
  "@t3tools/source-control-tanstack-source",
]);

const NON_CORE_PACKAGE_DIRS = [
  "apps/marketing",
  "evals",
  "packages/issue-tracker-linear",
  "packages/provider-cursor",
  "packages/provider-fx",
  "packages/provider-grok",
  "packages/provider-kiro",
  "packages/provider-muse",
  "packages/provider-opencode",
  "packages/provider-pi",
  "packages/source-control-azure-devops",
  "packages/source-control-bitbucket",
  "packages/source-control-cursor-origin",
  "packages/source-control-forgejo",
  "packages/source-control-gitcafe",
  "packages/source-control-gitlab",
  "packages/source-control-tanstack-source",
];

const UNUSED_SERVER_PROVIDER_TESTS = [
  "src/orchestration-v2/Adapters/FxAdapterV2.test.ts",
  "src/orchestration-v2/Adapters/GrokAdapterV2.test.ts",
  "src/orchestration-v2/Adapters/KiroAdapterV2.test.ts",
  "src/orchestration-v2/Adapters/OpenCode2AdapterV2.test.ts",
  "src/orchestration-v2/OpenCode2OrchestratorV2.integration.test.ts",
  "src/orchestration-v2/testkit/CursorReplayFixtures.integration.test.ts",
  "src/orchestration-v2/testkit/FxReplayFixtures.integration.test.ts",
  "src/orchestration-v2/testkit/GrokReplayFixtures.integration.test.ts",
  "src/orchestration-v2/testkit/KiroReplayFixtures.integration.test.ts",
  "src/orchestration-v2/testkit/MuseReplayFixtures.integration.test.ts",
  "src/orchestration-v2/testkit/OpenCode2PendingSnapshots.evidence.test.ts",
  "src/orchestration-v2/testkit/OpenCodeReplayFixtures.integration.test.ts",
  "src/orchestration-v2/testkit/PiReplayFixtures.integration.test.ts",
];

const UNUSED_SERVER_PROVIDER_SOURCES = [
  /^packages\/provider-(cursor|fx|grok|kiro|muse|opencode|pi)\//,
  /^apps\/server\/src\/orchestration-v2\/Adapters\/(Fx|Grok|Kiro|OpenCode2)/,
  /^apps\/server\/src\/orchestration-v2\/OpenCode2/,
  /^apps\/server\/src\/orchestration-v2\/testkit\/(Cursor|Fx|Grok|Kiro|Muse|OpenCode|Pi)/,
];

function readWorkspace() {
  const patterns = [];
  let inPackages = false;
  for (const line of fs.readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8").split("\n")) {
    if (/^\S/.test(line)) inPackages = line.startsWith("packages:");
    const entry = inPackages && line.match(/^\s+-\s+["']?([^"'\s]+)/);
    if (entry) patterns.push(entry[1]);
  }

  const dirs = patterns.flatMap((pattern) => {
    if (!pattern.endsWith("/*")) return [pattern];
    const parent = pattern.slice(0, -2);
    return fs.readdirSync(path.join(root, parent)).map((name) => `${parent}/${name}`);
  });

  const packages = [];
  for (const dir of dirs) {
    const manifestPath = path.join(root, dir, "package.json");
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const deps = {
      ...manifest.dependencies,
      ...manifest.devDependencies,
      ...manifest.peerDependencies,
    };
    packages.push({
      name: manifest.name,
      dir,
      hasTest: Boolean(manifest.scripts?.test),
      deps: Object.keys(deps).filter(
        (dep) =>
          String(deps[dep]).startsWith("workspace:") &&
          !BUILD_ONLY_DEPS[manifest.name]?.includes(dep),
      ),
    });
  }
  return packages;
}

// [] means inert; null means unknown and requires every job.
function ownersOf(file, packages) {
  const extra = EXTRA_OWNERS.flatMap(([pattern, names]) => (pattern.test(file) ? names : []));
  if (INERT.some((pattern) => pattern.test(file))) return extra;
  // A manifest can change dependencies or versions other packages read.
  if (path.posix.basename(file) === "package.json") return null;
  if (isStandaloneMacosPath(file)) return extra;
  if (RUNS_EVERYTHING.some((pattern) => pattern.test(file))) return null;
  // scripts/build-desktop-artifact.test.ts reads the crates' sources.
  if (RUST.test(file)) return ["@t3tools/scripts", ...extra];

  const owner = packages
    .filter((pkg) => file.startsWith(`${pkg.dir}/`))
    .sort((a, b) => b.dir.length - a.dir.length)[0];
  if (owner) return [owner.name, ...extra];
  return extra.length > 0 ? extra : null;
}

function decide(files, packages, full, options = {}) {
  const all = new Set(packages.map((pkg) => pkg.name));
  const core = Boolean(options.core) && !full;
  let affected = new Set();
  const directlyChanged = new Set();
  let everything = full || files === null;
  let rust = false;

  for (const file of files ?? []) {
    if (RUST.test(file)) rust = true;
    const owners = ownersOf(file, packages);
    if (owners === null) {
      everything = true;
      console.error(`Runs everything: ${file}`);
    } else {
      for (const owner of owners) {
        affected.add(owner);
        directlyChanged.add(owner);
      }
    }
  }

  // Release smoke reads scripts/ itself, not what the scripts tests read.
  let scriptsChanged = everything;
  if (everything) {
    affected = new Set(all);
  } else {
    let grew = true;
    while (grew) {
      grew = false;
      for (const pkg of packages) {
        if (!affected.has(pkg.name) && pkg.deps.some((dep) => affected.has(dep))) {
          affected.add(pkg.name);
          grew = true;
        }
      }
    }
    scriptsChanged = affected.has("@t3tools/scripts");
    for (const [name, deps] of Object.entries(TEST_ONLY_DEPS)) {
      if (deps.some((dep) => affected.has(dep))) affected.add(name);
    }
  }

  let prunedNonCore = false;
  if (core) {
    for (const name of affected) {
      if (NON_CORE_PACKAGES.has(name) && !directlyChanged.has(name)) {
        affected.delete(name);
        prunedNonCore = true;
      }
    }
  }

  const tested = packages.filter(
    (pkg) => pkg.hasTest && !OWN_TEST_JOB.has(pkg.name) && affected.has(pkg.name),
  );
  const has = (name) => affected.has(name);
  const desktopLaunch =
    everything ||
    files.some(
      (file) => !/\.test\.tsx?$/.test(file) && DESKTOP_LAUNCH.some((pattern) => pattern.test(file)),
    );
  const touchesUnusedServerProviders =
    files === null ||
    files.some((file) => UNUSED_SERVER_PROVIDER_SOURCES.some((pattern) => pattern.test(file)));
  const sortedAffected = [...affected].sort();

  return {
    affected: sortedAffected,
    outputs: {
      typecheck: affected.size > 0,
      // Empty means every workspace package (`vpr typecheck`).
      typecheck_packages: everything && !prunedNonCore ? "" : sortedAffected.join(" "),
      build: has("@t3tools/desktop") || has("t3") || has("@t3tools/web") || desktopLaunch,
      desktop_launch: desktopLaunch,
      test: tested.length > 0,
      // Empty means every package the Test job covers.
      test_packages: everything && !prunedNonCore ? "" : tested.map((pkg) => pkg.name).join(" "),
      test_web: has("@t3tools/web"),
      test_server: has("t3"),
      core_server_tests: core && !touchesUnusedServerProviders,
      rust: everything || rust,
      release_smoke: scriptsChanged,
      mobile_native: files === null || files.some((file) => MOBILE_NATIVE.test(file)),
    },
  };
}

function main() {
  const args = process.argv.slice(2);
  const pathsIndex = args.indexOf("--paths");
  const files =
    pathsIndex === -1
      ? null
      : fs
          .readFileSync(args[pathsIndex + 1], "utf8")
          .split("\n")
          .filter(Boolean);
  const { affected, outputs } = decide(files, readWorkspace(), args.includes("--full"), {
    core: args.includes("--core"),
  });

  console.error(`Affected packages: ${affected.join(", ") || "none"}`);
  for (const [key, value] of Object.entries(outputs)) console.log(`${key}=${value}`);
}

module.exports = {
  readWorkspace,
  decide,
  isStandaloneMacosPath,
  NON_CORE_PACKAGES,
  NON_CORE_PACKAGE_DIRS,
  UNUSED_SERVER_PROVIDER_TESTS,
};

if (require.main === module) main();
