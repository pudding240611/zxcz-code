import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

const TARGET_DIRS = ["apps/web/src", "apps/desktop/src", "packages/client-runtime/src"] as const;

/**
 * Only legal MIT/trademark fork attributions and legacy Windows userData migration
 * paths may reference "T3 Code" in client source files.
 */
const ALLOWED_T3_CODE_FILES = new Set([
  "apps/desktop/src/app/DesktopAppIdentity.ts",
  "apps/desktop/src/app/DesktopLegacyLocalStorage.ts",
  "apps/desktop/src/app/DesktopUserData.ts",
  "apps/web/src/components/settings/SettingsPanels.tsx",
]);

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
      } else if (/\.(ts|tsx|js|jsx)$/.test(name) && !/\.test\.(ts|tsx|js|jsx)$/.test(name)) {
        out.push(full);
      }
    }
    return out;
  });

describe("debrand regression guard", () => {
  it.effect("prevents new user-facing 'T3 Code' strings in web, desktop, and client-runtime", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoRoot = path.resolve(import.meta.dirname, "../../..");
      const violations: string[] = [];

      for (const relDir of TARGET_DIRS) {
        const files = yield* collectSourceFiles(path.join(repoRoot, relDir));
        for (const file of files) {
          const relPath = path.relative(repoRoot, file).split(path.sep).join("/");
          if (ALLOWED_T3_CODE_FILES.has(relPath)) continue;
          const content = yield* fs.readFileString(file);
          if (content.includes("T3 Code")) {
            violations.push(relPath);
          }
        }
      }

      expect(violations).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
