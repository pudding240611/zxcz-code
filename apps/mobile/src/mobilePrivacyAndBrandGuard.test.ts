import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  composerAttachmentFileReferenceKey,
  resolveOwnedComposerAttachmentFileUri,
} from "./lib/composerAttachmentFiles";

const mockRepoEnvState = vi.hoisted(() => ({
  env: {} as Record<string, string | undefined>,
}));

// Keep app.config.ts evaluation independent of local .env / .env.local files.
vi.mock("../../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({ ...mockRepoEnvState.env }),
}));

const MOBILE_ROOT = NodePath.resolve(import.meta.dirname, "..");
const LEGAL_ATTRIBUTION_PHRASE = "Unofficial fork of T3 Code, independently maintained by zxcz.";
const LEGAL_ATTRIBUTION_TRANSLATION_KEY = "1226247823c427ca";
const LEGAL_ATTRIBUTION_TRANSLATIONS: Readonly<Record<string, string>> = {
  de: "Inoffizieller Fork von T3 Code, unabhängig gepflegt von zxcz. T3 Tools, Inc. unterstützt und pflegt dieses Projekt nicht.",
  en: "Unofficial fork of T3 Code, independently maintained by zxcz. T3 Tools, Inc. does not endorse or maintain this project.",
  es: "Fork no oficial de T3 Code, mantenido independientemente por zxcz. T3 Tools, Inc. no respalda ni mantiene este proyecto.",
  fr: "Fork non officiel de T3 Code, maintenu indépendamment par zxcz. T3 Tools, Inc. ne soutient ni ne maintient ce projet.",
  ja: "T3 Code の非公式フォークです。zxcz が独自に保守しています。T3 Tools, Inc. による推奨や保守はありません。",
  ko: "zxcz가 독립적으로 유지 관리하는 T3 Code의 비공식 포크입니다. T3 Tools, Inc.는 이 프로젝트를 보증하거나 관리하지 않습니다.",
  "pt-BR":
    "Fork não oficial do T3 Code mantido de forma independente por zxcz. A T3 Tools, Inc. não endossa nem mantém este projeto.",
  ru: "Неофициальный форк T3 Code. Проект независимо поддерживает zxcz. T3 Tools, Inc. не одобряет и не обслуживает этот проект.",
  sv: "Inofficiell fork av T3 Code som underhålls självständigt av zxcz. T3 Tools, Inc. står inte bakom projektet och underhåller det inte.",
  zh: "本项目是 T3 Code 的非官方分支，由 zxcz 独立维护。T3 Tools, Inc. 未为本项目背书，也未参与维护。",
};

function hasDisallowedBrandInTranslation(locale: string, key: string, value: string): boolean {
  if (key === LEGAL_ATTRIBUTION_TRANSLATION_KEY) {
    const allowedPhrase = LEGAL_ATTRIBUTION_TRANSLATIONS[locale];
    if (!allowedPhrase || !value.includes(allowedPhrase)) {
      return true;
    }
    return /\bT3 Code\b/.test(value.replace(allowedPhrase, ""));
  }
  return /\bT3 Code\b/.test(value);
}

function extractBalancedSegment(
  source: string,
  openIndex: number,
  openChar: "(" | "[" | "{",
  closeChar: ")" | "]" | "}",
): string | null {
  if (source[openIndex] !== openChar) return null;
  let depth = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    const ch = source[index];
    if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openIndex, index + 1);
      }
    }
  }
  return null;
}

const DISALLOWED_URL_SESSION_RE =
  /URLSession\.shared\b|URLSessionConfiguration\.default\b|URLSession\s*\(\s*configuration\s*:\s*\.default\b/;

function hasEphemeralSessionInBlock(contents: string, anchor: RegExp): boolean {
  const match = anchor.exec(contents);
  if (!match) return false;
  const openBraceIndex = contents.indexOf("{", match.index);
  if (openBraceIndex < 0) return false;
  const block = extractBalancedSegment(contents, openBraceIndex, "{", "}");
  if (!block) return false;
  if (DISALLOWED_URL_SESSION_RE.test(block)) return false;
  return /\bURLSessionConfiguration\.ephemeral\b|\bconfiguration\s*:\s*\.ephemeral\b/.test(block);
}

const ALLOWED_CLIPBOARD_EXPIRY_ARGS = new Set([
  "300",
  "300.0",
  "contextFragmentExpirationSeconds",
  "Self.contextFragmentExpirationSeconds",
  "TimeInterval(contextFragmentExpirationSeconds)",
  "TimeInterval(Self.contextFragmentExpirationSeconds)",
]);
const CLIPBOARD_EXPIRY_CONST_RE =
  /^[\t ]*(?:(?:private|fileprivate|internal|static|let)\s+)+contextFragmentExpirationSeconds(?:\s*:\s*(?:TimeInterval|Double|Int))?\s*=\s*300(?:\.0)?[\t ]*$/m;

function hasLocalOnly300sClipboardSetItems(contents: string): boolean {
  const callRe = /UIPasteboard\.general\.setItems\s*\(/g;
  for (let match = callRe.exec(contents); match !== null; match = callRe.exec(contents)) {
    const openParenIndex = match.index + match[0].length - 1;
    const callArgs = extractBalancedSegment(contents, openParenIndex, "(", ")");
    if (!callArgs) continue;
    const optionsMatch = /\boptions\s*:\s*\[/.exec(callArgs);
    if (!optionsMatch) continue;
    const optionsBlock = extractBalancedSegment(
      callArgs,
      optionsMatch.index + optionsMatch[0].length - 1,
      "[",
      "]",
    );
    if (!optionsBlock) continue;
    if (!/\.localOnly\s*:\s*true\b/.test(optionsBlock)) continue;
    const expiryPrefix = /\.expirationDate\s*:\s*Date\(\)\.addingTimeInterval\s*\(/.exec(
      optionsBlock,
    );
    if (!expiryPrefix) continue;
    const argOpenIndex = expiryPrefix.index + expiryPrefix[0].length - 1;
    const balancedArg = extractBalancedSegment(optionsBlock, argOpenIndex, "(", ")");
    if (!balancedArg) continue;
    const remainderAfterArg = optionsBlock.slice(argOpenIndex + balancedArg.length);
    if (!/^\s*(?:,|\])/.test(remainderAfterArg)) continue;
    const normalizedArg = balancedArg.slice(1, -1).replace(/\s+/g, "");
    if (!ALLOWED_CLIPBOARD_EXPIRY_ARGS.has(normalizedArg)) continue;
    if (
      normalizedArg.includes("contextFragmentExpirationSeconds") &&
      !CLIPBOARD_EXPIRY_CONST_RE.test(contents)
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function walkFiles(dir: string, exts: ReadonlySet<string>, out: string[] = []): string[] {
  if (!NodeFS.existsSync(dir)) return out;
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "Vendor" || entry.name === "build") {
      continue;
    }
    const fullPath = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, exts, out);
    } else if (exts.has(NodePath.extname(entry.name))) {
      out.push(fullPath);
    }
  }
  return out;
}

describe("mobile privacy, branding, and upgrade-safety static guards", () => {
  it("forbids URLSession.shared and enforces ephemeral sessions, registered subscriber, Safe Browsing opt-out, and local-only clipboard expiry", () => {
    const modulesDir = NodePath.join(MOBILE_ROOT, "modules");
    const swiftFiles = walkFiles(modulesDir, new Set([".swift"]));
    expect(swiftFiles.length).toBeGreaterThan(0);

    const sessionViolations: string[] = [];
    const ephemeralEntrypoints = {
      composerIconSession: false,
      webSocketMakeSession: false,
      ephemeralFetchProvider: false,
      nativeFilePresentationSession: false,
      previewTunnelSession: false,
    };
    const subscriberClassNames: string[] = [];
    let hasSafeBrowsingDisabled = false;
    let hasClipboardSetItemsWithLocalOnlyAnd300sExpiry = false;

    for (const file of swiftFiles) {
      const contents = NodeFS.readFileSync(file, "utf8");
      if (DISALLOWED_URL_SESSION_RE.test(contents)) {
        sessionViolations.push(NodePath.relative(MOBILE_ROOT, file));
      }
      if (
        hasEphemeralSessionInBlock(
          contents,
          /private\s+static\s+let\s+iconSession\s*:\s*URLSession\s*=\s*\{/,
        )
      ) {
        ephemeralEntrypoints.composerIconSession = true;
      }
      if (
        hasEphemeralSessionInBlock(
          contents,
          /private\s+func\s+makeSession\s*\(\)\s*->\s*URLSession\s*\{/,
        )
      ) {
        ephemeralEntrypoints.webSocketMakeSession = true;
      }
      if (
        hasEphemeralSessionInBlock(
          contents,
          /static\s+func\s+installEphemeralConfigurationProviders\s*\(\)\s*\{/,
        )
      ) {
        ephemeralEntrypoints.ephemeralFetchProvider = true;
      }
      if (
        hasEphemeralSessionInBlock(
          contents,
          /private\s+static\s+let\s+ephemeralSession\s*:\s*URLSession\s*=\s*\{/,
        )
      ) {
        ephemeralEntrypoints.nativeFilePresentationSession = true;
      }
      if (
        hasEphemeralSessionInBlock(
          contents,
          /private\s+static\s+let\s+tunnelSession\s*:\s*URLSession\s*=\s*\{/,
        )
      ) {
        ephemeralEntrypoints.previewTunnelSession = true;
      }
      const subscriberMatch = /class\s+((?:Zxcz|T3)EphemeralFetchSubscriber)\b/.exec(contents);
      if (subscriberMatch?.[1]) {
        subscriberClassNames.push(subscriberMatch[1]);
      }
      if (/isFraudulentWebsiteWarningEnabled\s*=\s*false/.test(contents)) {
        hasSafeBrowsingDisabled = true;
      }
      if (hasLocalOnly300sClipboardSetItems(contents)) {
        hasClipboardSetItemsWithLocalOnlyAnd300sExpiry = true;
      }
    }

    const zxczNativeControlsDir = NodePath.join(modulesDir, "zxcz-native-controls");
    const expectedSubscriberClassName = "ZxczEphemeralFetchSubscriber";

    expect(NodeFS.existsSync(zxczNativeControlsDir)).toBe(true);
    expect(sessionViolations).toEqual([]);
    expect(ephemeralEntrypoints).toEqual({
      composerIconSession: true,
      webSocketMakeSession: true,
      ephemeralFetchProvider: true,
      nativeFilePresentationSession: true,
      previewTunnelSession: true,
    });
    expect(subscriberClassNames).toEqual([expectedSubscriberClassName]);
    expect(hasSafeBrowsingDisabled).toBe(true);
    expect(hasClipboardSetItemsWithLocalOnlyAnd300sExpiry).toBe(true);

    // Guard self-check: tampered expiry arguments, chained expiry arithmetic, or split setItems calls must fail.
    expect(
      hasLocalOnly300sClipboardSetItems(`
        static let contextFragmentExpirationSeconds: TimeInterval = 300
        UIPasteboard.general.setItems([items], options: [
          .localOnly: true,
          .expirationDate: Date().addingTimeInterval(Self.contextFragmentExpirationSeconds).addingTimeInterval(2700),
        ])
      `),
    ).toBe(false);
    expect(
      hasLocalOnly300sClipboardSetItems(`
        UIPasteboard.general.setItems([items], options: [
          .localOnly: true,
          .expirationDate: Date().addingTimeInterval(300) + 2700,
        ])
      `),
    ).toBe(false);
    expect(
      hasLocalOnly300sClipboardSetItems(`
        static let contextFragmentExpirationSeconds: TimeInterval = 3000
        UIPasteboard.general.setItems([items], options: [
          .localOnly: true,
          .expirationDate: Date().addingTimeInterval(Self.contextFragmentExpirationSeconds),
        ])
      `),
    ).toBe(false);
    expect(
      hasLocalOnly300sClipboardSetItems(`
        static let contextFragmentExpirationSeconds: TimeInterval = 300
        UIPasteboard.general.setItems([items], options: [
          .localOnly: true,
          .expirationDate: Date().addingTimeInterval(Self.contextFragmentExpirationSeconds * 10),
        ])
      `),
    ).toBe(false);
    expect(
      hasLocalOnly300sClipboardSetItems(`
        static let contextFragmentExpirationSeconds: TimeInterval = 300
        UIPasteboard.general.setItems([items], options: [
          .localOnly: true,
          .expirationDate: Date().addingTimeInterval(TimeInterval(Self.contextFragmentExpirationSeconds) * 10),
        ])
      `),
    ).toBe(false);
    expect(
      hasLocalOnly300sClipboardSetItems(`
        static let contextFragmentExpirationSeconds: TimeInterval = 300 /* seconds */ * 10
        UIPasteboard.general.setItems([items], options: [
          .localOnly: true,
          .expirationDate: Date().addingTimeInterval(Self.contextFragmentExpirationSeconds),
        ])
      `),
    ).toBe(false);
    expect(
      hasLocalOnly300sClipboardSetItems(`
        UIPasteboard.general.setItems([items], options: [
          .localOnly: true,
          .expirationDate: Date().addingTimeInterval(3000),
        ])
      `),
    ).toBe(false);
    expect(
      hasLocalOnly300sClipboardSetItems(`
        UIPasteboard.general.setItems([items], options: [.localOnly: true])
        UIPasteboard.general.setItems([items], options: [.expirationDate: Date().addingTimeInterval(300)])
      `),
    ).toBe(false);

    // Verify the expected subscriber class is registered in expo-module.config.json for the active module directory.
    const nativeControlsConfigPath = NodePath.join(
      zxczNativeControlsDir,
      "expo-module.config.json",
    );
    expect(NodeFS.existsSync(nativeControlsConfigPath)).toBe(true);
    const nativeControlsConfig = JSON.parse(
      NodeFS.readFileSync(nativeControlsConfigPath, "utf8"),
    ) as { readonly apple?: { readonly appDelegateSubscribers?: ReadonlyArray<string> } };
    expect(nativeControlsConfig.apple?.appDelegateSubscribers).toContain(
      expectedSubscriberClassName,
    );
    expect(nativeControlsConfig.apple?.appDelegateSubscribers).not.toContain(
      "T3EphemeralFetchSubscriber",
    );
  });

  it("forbids any remaining t3-* directories in apps/mobile/modules", () => {
    const modulesDir = NodePath.join(MOBILE_ROOT, "modules");
    const legacyDirs = NodeFS.readdirSync(modulesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("t3-"))
      .map((entry) => entry.name);
    expect(legacyDirs).toEqual([]);
  });

  it("forbids reintroducing user-facing 'T3 Code' branding outside the exact legal attribution phrase", () => {
    const srcFiles = walkFiles(NodePath.join(MOBILE_ROOT, "src"), new Set([".ts", ".tsx"]));
    const i18nFiles = walkFiles(
      NodePath.join(MOBILE_ROOT, "src", "i18n", "translations"),
      new Set([".json"]),
    );
    expect(i18nFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of srcFiles) {
      const rel = NodePath.relative(MOBILE_ROOT, file).replaceAll("\\", "/");
      if (rel.endsWith(".test.ts") || rel.endsWith(".test.tsx")) {
        continue;
      }
      const contents = NodeFS.readFileSync(file, "utf8");
      const scrubbed =
        rel === "src/features/settings/SettingsAboutRouteScreen.tsx"
          ? contents.replace(LEGAL_ATTRIBUTION_PHRASE, "")
          : contents;
      if (/\bT3 Code\b/.test(scrubbed)) {
        violations.push(rel);
      }
    }
    for (const file of i18nFiles) {
      const rel = NodePath.relative(MOBILE_ROOT, file).replaceAll("\\", "/");
      const locale = NodePath.basename(file, ".json");
      const parsed = JSON.parse(NodeFS.readFileSync(file, "utf8")) as Record<string, unknown>;
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === "string" && hasDisallowedBrandInTranslation(locale, key, value)) {
          violations.push(`${rel}#${key}`);
        }
      }
    }
    expect(violations).toEqual([]);

    // Guard self-check: appending extra T3 Code branding inside the legal attribution key must fail.
    expect(
      hasDisallowedBrandInTranslation(
        "en",
        LEGAL_ATTRIBUTION_TRANSLATION_KEY,
        `${LEGAL_ATTRIBUTION_TRANSLATIONS.en} Download T3 Code today.`,
      ),
    ).toBe(true);
    expect(
      hasDisallowedBrandInTranslation(
        "zh",
        LEGAL_ATTRIBUTION_TRANSLATION_KEY,
        `${LEGAL_ATTRIBUTION_TRANSLATIONS.zh} Download T3 Code today.`,
      ),
    ).toBe(true);
  });

  it("evaluates app.config.ts under isolated SideStore Personal Team env and enforces single App ID without extensions or App Groups", async () => {
    const originalEnv = { ...process.env };
    try {
      delete process.env.ZXCZ_MOBILE_APP_NAME;
      delete process.env.T3_MOBILE_APP_NAME;
      mockRepoEnvState.env = {
        APP_VARIANT: "production",
        ZXCZ_IOS_PERSONAL_TEAM: "1",
        ZXCZ_IOS_PERSONAL_TEAM_BUNDLE_ID: "de.zxcz.code",
      };
      vi.resetModules();
      const loaded = await import("../app.config.ts");
      const config = loaded.default;

      expect(config.name).toBe("zxcz Code");
      expect(config.ios?.bundleIdentifier).toBe("de.zxcz.code");
      expect(config.android?.package).toBe("de.zxcz.code");

      const plugins = config.plugins ?? [];
      const pluginNames = plugins.map((entry) => (Array.isArray(entry) ? entry[0] : entry));
      expect(pluginNames).not.toContain("expo-widgets");

      const sharingEntry = plugins.find(
        (entry): entry is [string, { readonly ios?: { readonly enabled?: boolean } }] =>
          Array.isArray(entry) && entry[0] === "expo-sharing",
      );
      expect(sharingEntry?.[1]?.ios?.enabled).toBe(false);

      const entitlements = (config.ios?.entitlements ?? {}) as Record<string, unknown>;
      expect(entitlements["com.apple.security.application-groups"]).toBeUndefined();
    } finally {
      mockRepoEnvState.env = {};
      process.env = originalEnv;
      vi.resetModules();
    }
  });

  it("preserves provider account email display and managed policy gating on mobile settings", () => {
    const screen = NodeFS.readFileSync(
      NodePath.join(MOBILE_ROOT, "src/features/settings/SettingsProviderAccountsRouteScreen.tsx"),
      "utf8",
    );
    expect(screen).toContain("provider.auth.email?.trim()");
    expect(screen).toContain("isManagedDriverAllowed(");
  });

  it("preserves legacy storage keys and resolves legacy attachment paths for zero-data-loss upgrades", () => {
    const db = NodeFS.readFileSync(
      NodePath.join(MOBILE_ROOT, "src/persistence/mobile-database.ts"),
      "utf8",
    );
    const storage = NodeFS.readFileSync(
      NodePath.join(MOBILE_ROOT, "src/persistence/mobile-storage.ts"),
      "utf8",
    );
    const prefs = NodeFS.readFileSync(
      NodePath.join(MOBILE_ROOT, "src/persistence/mobile-preferences.ts"),
      "utf8",
    );
    const catalog = NodeFS.readFileSync(
      NodePath.join(MOBILE_ROOT, "src/connection/catalog-store.ts"),
      "utf8",
    );

    expect(db).toContain('LEGACY_DATABASE_NAME = "t3code-client.db"');
    expect(storage).toContain(
      'LEGACY_AGENT_AWARENESS_DEVICE_ID_KEY = "t3code.agent-awareness.device-id"',
    );
    expect(prefs).toContain('LEGACY_PREFERENCES_KEY = "t3code.preferences"');
    expect(catalog).toContain('LEGACY_CONNECTION_CATALOG_KEY = "t3code.connection-catalog.v1"');
    expect(catalog).toContain('LEGACY_CONNECTIONS_KEY = "t3code.connections"');

    // Behavioral check: legacy composer attachment URIs still rebase cleanly across iOS container moves.
    const legacyUri =
      "file:///var/mobile/Containers/Data/Application/11111111-1111-4111-8111-111111111111/Documents/t3-composer-attachments/33333333-3333-4333-8333-333333333333-note.pdf";
    const newDocUri =
      "file:///var/mobile/Containers/Data/Application/22222222-2222-4222-8222-222222222222/Documents/";
    const resolved = resolveOwnedComposerAttachmentFileUri(legacyUri, newDocUri);
    expect(resolved).toBe(
      `${newDocUri}t3-composer-attachments/33333333-3333-4333-8333-333333333333-note.pdf`,
    );
    expect(composerAttachmentFileReferenceKey(legacyUri)).toBe(
      composerAttachmentFileReferenceKey(resolved!),
    );
  });
});
