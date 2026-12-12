// @effect-diagnostics nodeBuiltinImport:off -- synchronous Vitest config helper runs before Effect startup.
import * as NodePath from "node:path";

export const NON_ISOLATED_TEST_PACKAGES: ReadonlySet<string> = new Set([
  "packages/shared",
  "packages/contracts",
  "packages/source-control-core",
  "packages/provider-core",
  "packages/effect-acp",
  "packages/effect-codex-app-server",
  "packages/ssh",
  "packages/tailscale",
]);

const VITEST_SUBCOMMANDS = new Set(["run", "watch", "bench", "typecheck", "related", "list"]);

// Flags that always consume the following argv token when not written as `--flag=value`.
const FLAGS_WITH_VALUE = new Set([
  "-c",
  "--config",
  "-r",
  "--root",
  "--dir",
  "-t",
  "--testNamePattern",
  "--project",
  "--shard",
  "--maxWorkers",
  "--minWorkers",
  "--maxConcurrency",
  "--maxThreads",
  "--minThreads",
  "--reporter",
  "--outputFile",
  "--environment",
  "--pool",
  "--testTimeout",
  "--hookTimeout",
  "--teardownTimeout",
  "--bail",
  "--retry",
  "--mode",
  "--configLoader",
  "--exclude",
  "--include",
  "--setupFiles",
]);

export interface VitestProjectSelection {
  readonly packages: ReadonlyArray<string>;
  readonly includeRoot: boolean;
  readonly rootIsolateFalse: boolean;
}

/**
 * Narrows repo-root Vitest `projects` to only the package configs matching explicit CLI paths.
 * Falls back to all projects whenever filters are ambiguous (substrings, `--project`, or empty).
 */
export function selectVitestProjects(input: {
  readonly argv: ReadonlyArray<string>;
  readonly rootDir: string;
  readonly testConfigPackages: ReadonlyArray<string>;
  readonly pathExists: (absPath: string) => boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): VitestProjectSelection {
  const full: VitestProjectSelection = {
    packages: [...input.testConfigPackages],
    includeRoot: true,
    rootIsolateFalse: false,
  };
  if (input.env?.VITEST_FULL_PROJECTS === "1") return full;

  const positionals: Array<string> = [];
  let seenSubcommand = false;
  let afterDoubleDash = false;

  for (let index = 0; index < input.argv.length; index += 1) {
    const token = input.argv[index]!;
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (token === "--project" || token.startsWith("--project=")) {
      return full;
    }
    if (token.startsWith("-")) {
      if (!token.includes("=") && FLAGS_WITH_VALUE.has(token)) {
        index += 1;
      }
      continue;
    }
    if (!seenSubcommand && VITEST_SUBCOMMANDS.has(token)) {
      seenSubcommand = true;
      if (token === "related" || token === "list") return full;
      continue;
    }
    seenSubcommand = true;
    positionals.push(token);
  }

  if (positionals.length === 0) return full;

  const selectedPackages = new Set<string>();
  let includeRoot = false;
  let allRootTargetsNonIsolated = true;

  for (const rawTarget of positionals) {
    const target = rawTarget.replace(/:\d+(?::\d+)?$/, "");
    const absPath = NodePath.resolve(input.rootDir, target);
    const rel = NodePath.relative(input.rootDir, absPath).replaceAll("\\", "/");
    if (rel === "" || rel.startsWith("..") || !input.pathExists(absPath)) {
      return full;
    }

    if (rel === "native/kde-snap-shot" || rel.startsWith("native/kde-snap-shot/")) {
      selectedPackages.add("apps/desktop");
      continue;
    }

    const directPkg = input.testConfigPackages.find(
      (dir) => rel === dir || rel.startsWith(`${dir}/`),
    );
    if (directPkg !== undefined) {
      selectedPackages.add(directPkg);
      continue;
    }

    const nestedPkgs = input.testConfigPackages.filter((dir) => dir.startsWith(`${rel}/`));
    if (nestedPkgs.length > 0) {
      for (const pkg of nestedPkgs) selectedPackages.add(pkg);
      includeRoot = true;
      allRootTargetsNonIsolated = false;
      continue;
    }

    includeRoot = true;
    const isNonIsolated = [...NON_ISOLATED_TEST_PACKAGES].some(
      (dir) => rel === dir || rel.startsWith(`${dir}/`),
    );
    if (!isNonIsolated) {
      allRootTargetsNonIsolated = false;
    }
  }

  return {
    packages: input.testConfigPackages.filter((dir) => selectedPackages.has(dir)),
    includeRoot,
    rootIsolateFalse: includeRoot && allRootTargetsNonIsolated,
  };
}
