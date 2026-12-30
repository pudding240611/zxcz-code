import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

const TARGET_DIRS = [
  "apps/web/src",
  "apps/desktop/src",
  "apps/marketing/src",
  "packages/client-runtime/src",
] as const;

const DISALLOWED_PATTERNS: ReadonlyArray<RegExp> = [/\bt3\s+code\b/i, /Run `t3 /i];

const ALLOWED_LEGACY_CLI_FILES = new Set([
  "apps/desktop/src/wsl/DesktopWslBackend.ts",
  "apps/web/src/components/cloud/ConnectCliAuthSurface.tsx",
  "apps/web/src/components/settings/SavedEnvironmentRows.tsx",
  "packages/client-runtime/src/connection/diagnosis.ts",
]);

/**
 * Only exact legal MIT/trademark fork attribution lines, legacy Windows userData
 * migration profile names, and existing `t3` CLI binary instructions may match.
 */
function isAllowedLegacyReferenceLine(relPath: string, line: string): boolean {
  if (
    relPath === "apps/desktop/src/app/DesktopUserData.ts" ||
    relPath === "apps/desktop/src/app/DesktopLegacyLocalStorage.ts"
  ) {
    return line.includes('"T3 Code (Alpha)"');
  }
  if (
    relPath === "apps/desktop/src/app/DesktopAppIdentity.ts" ||
    relPath === "apps/web/src/components/settings/SettingsPanels.tsx" ||
    relPath.startsWith("apps/marketing/src/")
  ) {
    return /fork of T3 Code|T3 Code|Original T3 Code source/i.test(line);
  }
  if (ALLOWED_LEGACY_CLI_FILES.has(relPath) && !/\bt3\s+code\b/i.test(line)) {
    return /Run `t3 /i.test(line);
  }
  return false;
}

const collectSourceFiles = (
  dir: string,
): Effect.Effect<
  ReadonlyArray<string>,
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const entries = yield* fs.readDirectory(dir);
    const out: string[] = [];
    for (const name of entries) {
      if (name === "node_modules" || name === "dist" || name === "translations") continue;
      const full = path.join(dir, name);
      const info = yield* fs.stat(full);
      if (info.type === "Directory") {
        out.push(...(yield* collectSourceFiles(full)));
      } else if (/\.(ts|tsx|js|jsx|astro)$/.test(name) && !/\.test\.(ts|tsx|js|jsx)$/.test(name)) {
        out.push(full);
      }
    }
    return out;
  });

describe("debrand regression guard", () => {
  it.effect(
    "prevents new user-facing 'T3 Code' or legacy CLI instructions in web, desktop, marketing, and client-runtime",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repoRoot = path.resolve(import.meta.dirname, "../../..");
        const violations: string[] = [];

        for (const relDir of TARGET_DIRS) {
          const files = yield* collectSourceFiles(path.join(repoRoot, relDir));
          for (const file of files) {
            const relPath = path.relative(repoRoot, file).split(path.sep).join("/");
            const content = yield* fs.readFileString(file);
            const lines = content.split("\n");
            for (let idx = 0; idx < lines.length; idx++) {
              const line = lines[idx] ?? "";
              if (
                DISALLOWED_PATTERNS.some((pattern) => pattern.test(line)) &&
                !isAllowedLegacyReferenceLine(relPath, line)
              ) {
                violations.push(`${relPath}:${idx + 1}: ${line.trim()}`);
              }
            }
          }
        }

        expect(violations).toEqual([]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
