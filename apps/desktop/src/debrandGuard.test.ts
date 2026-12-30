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

const WEB_TRANSLATIONS_DIR = "apps/web/src/i18n/translations";
const EXPECTED_WEB_TRANSLATION_FILES = [
  "de.json",
  "en.json",
  "es.json",
  "fr.json",
  "ja.json",
  "ko.json",
  "pt-BR.json",
  "ru.json",
  "sv.json",
  "zh.json",
] as const;

const DISALLOWED_PATTERNS: ReadonlyArray<RegExp> = [/\bt3\s+code\b/i, /Run `t3 /i];

// Legacy CLI references awaiting separate web and cross-app client-runtime i18n cleanup.
const ALLOWED_LEGACY_CLI_FILES = new Set([
  "apps/desktop/src/wsl/DesktopWslBackend.ts",
  "apps/web/src/components/cloud/ConnectCliAuthSurface.tsx",
  "apps/web/src/components/settings/SavedEnvironmentRows.tsx",
  "packages/client-runtime/src/connection/diagnosis.ts",
]);

// Exact About-page legal attribution key across all 10 web locale catalogs.
const ALLOWED_WEB_TRANSLATION_ATTRIBUTION_KEYS = new Set(["a2c8d3233040963e"]);

// Legacy CLI keys in web en.json whose source strings are tracked in ALLOWED_LEGACY_CLI_FILES.
const ALLOWED_WEB_TRANSLATION_LEGACY_CLI_KEYS = new Set([
  "5d11910833c27d35",
  "9cc57bb41f513f35",
  "09e69d04f7e588eb",
  "bf1a82ceb6a864f5",
  "e7f1b51dc64d2ed6",
]);

function isLegalForkAttributionText(text: string): boolean {
  return (
    /fork of T3 Code/i.test(text) ||
    /Original T3 Code source/i.test(text) ||
    (/T3 Code/i.test(text) && /T3 Tools,\s*Inc\./i.test(text))
  );
}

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
    return isLegalForkAttributionText(line);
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
        let scannedMarketingAstroCount = 0;
        let scannedMarketingI18nCount = 0;

        for (const relDir of TARGET_DIRS) {
          const files = yield* collectSourceFiles(path.join(repoRoot, relDir));
          for (const file of files) {
            const relPath = path.relative(repoRoot, file).split(path.sep).join("/");
            if (relPath.startsWith("apps/marketing/src/") && relPath.endsWith(".astro")) {
              scannedMarketingAstroCount += 1;
            }
            if (relPath.startsWith("apps/marketing/src/i18n/") && relPath.endsWith(".ts")) {
              scannedMarketingI18nCount += 1;
            }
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

        expect(scannedMarketingAstroCount).toBeGreaterThan(0);
        expect(scannedMarketingI18nCount).toBeGreaterThan(0);
        expect(violations).toEqual([]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "scans all 10 web i18n translation JSON catalogs and exempts only exact About attribution keys",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repoRoot = path.resolve(import.meta.dirname, "../../..");
        const translationsDir = path.join(repoRoot, WEB_TRANSLATIONS_DIR);
        const files = (yield* fs.readDirectory(translationsDir))
          .filter((name) => name.endsWith(".json"))
          .toSorted();

        expect(files).toEqual([...EXPECTED_WEB_TRANSLATION_FILES]);

        const violations: string[] = [];
        for (const fileName of files) {
          const relPath = `${WEB_TRANSLATIONS_DIR}/${fileName}`;
          const raw = yield* fs.readFileString(path.join(translationsDir, fileName));
          const catalog = JSON.parse(raw) as Record<string, unknown>;
          for (const [key, value] of Object.entries(catalog)) {
            const text = typeof value === "string" ? value : JSON.stringify(value);
            const hasT3Code = /\bt3\s+code\b/i.test(text);
            const hasLegacyCli = /Run `t3 /i.test(text);
            if (!hasT3Code && !hasLegacyCli) continue;

            if (
              hasT3Code &&
              !hasLegacyCli &&
              ALLOWED_WEB_TRANSLATION_ATTRIBUTION_KEYS.has(key) &&
              isLegalForkAttributionText(text)
            ) {
              continue;
            }
            if (!hasT3Code && hasLegacyCli && ALLOWED_WEB_TRANSLATION_LEGACY_CLI_KEYS.has(key)) {
              continue;
            }
            violations.push(`${relPath}[${key}]: ${text}`);
          }
        }

        expect(violations).toEqual([]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
