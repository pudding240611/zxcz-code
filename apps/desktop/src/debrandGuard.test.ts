import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import legacyT3ConnectBaseline from "./debrandGuard.legacyT3ConnectBaseline.json" with { type: "json" };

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

const T3_CODE_PATTERN = /\bt3\s+code\b/i;
const T3_CONNECT_PATTERN = /\bt3\s+connect\b/i;
const LEGACY_CLI_PATTERN = /Run `t3 /i;

const DISALLOWED_PATTERNS: ReadonlyArray<RegExp> = [
  T3_CODE_PATTERN,
  T3_CONNECT_PATTERN,
  LEGACY_CLI_PATTERN,
];

// Exact existing legacy CLI instruction snippets awaiting separate cleanup (never whole-file exemptions).
const ALLOWED_LEGACY_CLI_LINE_SNIPPETS: Readonly<Record<string, ReadonlyArray<string>>> = {
  "apps/desktop/src/wsl/DesktopWslBackend.ts": [
    "run `t3 service uninstall` and optionally reinstall with `t3 service install`",
  ],
  "apps/web/src/components/cloud/ConnectCliAuthSurface.tsx": [
    "Re-run `t3 connect` in your terminal and open the freshly printed URL.",
  ],
  "apps/web/src/components/settings/SavedEnvironmentRows.tsx": [
    "Run `t3 connect link` on the host to link it again.",
    "Run `t3 connect link` on the host, then restart zxcz Code there.",
  ],
  "packages/client-runtime/src/connection/diagnosis.ts": [
    "On {host}, check Settings > Sharing & access or run `t3 connect status`.",
    "Or run `t3 auth connect-device approve {code}` on {host}.",
  ],
};

const ALLOWED_LEGACY_T3_CONNECT_LINES: Readonly<Record<string, ReadonlySet<string>>> =
  Object.fromEntries(
    Object.entries(legacyT3ConnectBaseline.sourceLines).map(([relPath, lines]) => [
      relPath,
      new Set(lines),
    ]),
  );

// Exact About-page legal attribution key across all 10 web locale catalogs.
const ALLOWED_WEB_TRANSLATION_ATTRIBUTION_KEYS = new Set(["a2c8d3233040963e"]);

// Legacy CLI keys in web en.json whose source strings are tracked in ALLOWED_LEGACY_CLI_LINE_SNIPPETS.
const ALLOWED_WEB_TRANSLATION_LEGACY_CLI_KEYS = new Set([
  "5d11910833c27d35",
  "9cc57bb41f513f35",
  "09e69d04f7e588eb",
  "bf1a82ceb6a864f5",
  "e7f1b51dc64d2ed6",
]);

const ALLOWED_WEB_TRANSLATION_LEGACY_T3_CONNECT_KEYS = new Set(
  legacyT3ConnectBaseline.translationKeys,
);

function findJsonKeyLineNumber(raw: string, key: string): number {
  const needle = `${JSON.stringify(key)}:`;
  const lines = raw.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    if ((lines[idx] ?? "").includes(needle)) {
      return idx + 1;
    }
  }
  return 1;
}

function isLegalForkAttributionText(text: string): boolean {
  return (
    /fork of T3 Code/i.test(text) ||
    /Original T3 Code source/i.test(text) ||
    (/T3 Code/i.test(text) && /T3 Tools,\s*Inc\./i.test(text))
  );
}

/**
 * Only exact legal MIT/trademark fork attribution lines, legacy Windows userData
 * migration profile names, exact existing `t3` CLI binary instructions, and exact
 * baseline `T3 Connect` relay lines may match.
 */
function isAllowedLegacyReferenceLine(relPath: string, line: string): boolean {
  const hasT3Code = T3_CODE_PATTERN.test(line);
  const hasT3Connect = T3_CONNECT_PATTERN.test(line);
  const hasLegacyCli = LEGACY_CLI_PATTERN.test(line);

  if (hasT3Code) {
    const allowedT3Code =
      ((relPath === "apps/desktop/src/app/DesktopUserData.ts" ||
        relPath === "apps/desktop/src/app/DesktopLegacyLocalStorage.ts") &&
        line.includes('"T3 Code (Alpha)"')) ||
      ((relPath === "apps/desktop/src/app/DesktopAppIdentity.ts" ||
        relPath === "apps/web/src/components/settings/SettingsPanels.tsx" ||
        relPath.startsWith("apps/marketing/src/")) &&
        isLegalForkAttributionText(line));
    if (!allowedT3Code) return false;
  }

  if (hasLegacyCli) {
    const allowedSnippets = ALLOWED_LEGACY_CLI_LINE_SNIPPETS[relPath];
    if (!allowedSnippets?.some((snippet) => line.includes(snippet))) {
      return false;
    }
  }

  if (hasT3Connect) {
    const allowedLines = ALLOWED_LEGACY_T3_CONNECT_LINES[relPath];
    if (!allowedLines?.has(line.trim())) {
      return false;
    }
  }

  return hasT3Code || hasT3Connect || hasLegacyCli;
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
            const hasT3Code = T3_CODE_PATTERN.test(text);
            const hasT3Connect = T3_CONNECT_PATTERN.test(text);
            const hasLegacyCli = LEGACY_CLI_PATTERN.test(text);
            if (!hasT3Code && !hasT3Connect && !hasLegacyCli) continue;

            const t3CodeAllowed =
              !hasT3Code ||
              (ALLOWED_WEB_TRANSLATION_ATTRIBUTION_KEYS.has(key) &&
                isLegalForkAttributionText(text));
            const t3ConnectAllowed =
              !hasT3Connect || ALLOWED_WEB_TRANSLATION_LEGACY_T3_CONNECT_KEYS.has(key);
            const legacyCliAllowed =
              !hasLegacyCli || ALLOWED_WEB_TRANSLATION_LEGACY_CLI_KEYS.has(key);

            if (t3CodeAllowed && t3ConnectAllowed && legacyCliAllowed) {
              continue;
            }
            const lineNumber = findJsonKeyLineNumber(raw, key);
            violations.push(`${relPath}:${lineNumber} [${key}]: ${text}`);
          }
        }

        expect(violations).toEqual([]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
