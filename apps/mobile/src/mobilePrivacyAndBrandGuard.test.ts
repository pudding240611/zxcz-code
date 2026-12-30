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

function extractBalancedSegment(
  source: string,
  openIndex: number,
  openChar: "(" | "[",
  closeChar: ")" | "]",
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

const CLIPBOARD_EXPIRY_CALL_RE =
  /\.expirationDate\s*:\s*Date\(\)\.addingTimeInterval\(\s*(300(?:\.0)?|(?:TimeInterval\(\s*)?(?:Self\.)?contextFragmentExpirationSeconds\s*\)?)\s*\)/;
const CLIPBOARD_EXPIRY_CONST_RE =
  /\bcontextFragmentExpirationSeconds\s*(?::\s*[A-Za-z0-9_]+\s*)?=\s*300(?:\.0)?(?!\d)(?=\s*(?:$|[\r\n;]|\/\/|\/\*))/m;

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
    const expiryMatch = CLIPBOARD_EXPIRY_CALL_RE.exec(optionsBlock);
    if (!expiryMatch?.[1]) continue;
    if (
      expiryMatch[1].includes("contextFragmentExpirationSeconds") &&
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

    const sharedViolations: string[] = [];
    let ephemeralCount = 0;
    let subscriberClassName: string | null = null;
    let hasSafeBrowsingDisabled = false;
    let hasClipboardSetItemsWithLocalOnlyAnd300sExpiry = false;

    for (const file of swiftFiles) {
      const contents = NodeFS.readFileSync(file, "utf8");
      if (contents.includes("URLSession.shared")) {
        sharedViolations.push(NodePath.relative(MOBILE_ROOT, file));
      }
      const ephemeralMatches = contents.match(/\.ephemeral\b/g);
      if (ephemeralMatches) {
        ephemeralCount += ephemeralMatches.length;
      }
      const subscriberMatch = /class\s+((?:Zxcz|T3)EphemeralFetchSubscriber)\b/.exec(contents);
      if (subscriberMatch?.[1]) {
        subscriberClassName = subscriberMatch[1];
      }
      if (/isFraudulentWebsiteWarningEnabled\s*=\s*false/.test(contents)) {
        hasSafeBrowsingDisabled = true;
      }
      if (hasLocalOnly300sClipboardSetItems(contents)) {
        hasClipboardSetItemsWithLocalOnlyAnd300sExpiry = true;
      }
    }

    expect(sharedViolations).toEqual([]);
    expect(ephemeralCount).toBeGreaterThanOrEqual(5);
    expect(subscriberClassName).not.toBeNull();
    expect(hasSafeBrowsingDisabled).toBe(true);
    expect(hasClipboardSetItemsWithLocalOnlyAnd300sExpiry).toBe(true);

    // Guard self-check: tampered expiry arguments or split setItems calls must fail.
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

    // Verify the subscriber class is actually registered in expo-module.config.json.
    const nativeControlsConfigPath = ["zxcz-native-controls", "t3-native-controls"]
      .map((dir) => NodePath.join(modulesDir, dir, "expo-module.config.json"))
      .find((candidate) => NodeFS.existsSync(candidate));
    expect(nativeControlsConfigPath).toBeDefined();
    const nativeControlsConfig = JSON.parse(
      NodeFS.readFileSync(nativeControlsConfigPath!, "utf8"),
    ) as { readonly apple?: { readonly appDelegateSubscribers?: ReadonlyArray<string> } };
    expect(nativeControlsConfig.apple?.appDelegateSubscribers).toContain(subscriberClassName);
  });

  it("forbids reintroducing user-facing 'T3 Code' branding outside the exact legal attribution phrase", () => {
    const srcFiles = walkFiles(NodePath.join(MOBILE_ROOT, "src"), new Set([".ts", ".tsx"]));
    const i18nFiles = walkFiles(
      NodePath.join(MOBILE_ROOT, "src", "i18n", "translations"),
      new Set([".json"]),
    );
    expect(i18nFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of [...srcFiles, ...i18nFiles]) {
      const rel = NodePath.relative(MOBILE_ROOT, file).replaceAll("\\", "/");
      if (rel.endsWith(".test.ts") || rel.endsWith(".test.tsx")) {
        continue;
      }
      const contents = NodeFS.readFileSync(file, "utf8");
      let scrubbed = contents;
      if (rel === "src/features/settings/SettingsAboutRouteScreen.tsx") {
        scrubbed = scrubbed.replaceAll(LEGAL_ATTRIBUTION_PHRASE, "");
      } else if (rel.startsWith("src/i18n/translations/")) {
        scrubbed = scrubbed.replace(/"1226247823c427ca":\s*"[^"]*"/g, "");
      }
      if (/\bT3 Code\b/.test(scrubbed)) {
        violations.push(rel);
      }
    }
    expect(violations).toEqual([]);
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
