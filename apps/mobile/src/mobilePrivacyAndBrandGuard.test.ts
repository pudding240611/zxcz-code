import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const MOBILE_ROOT = NodePath.resolve(import.meta.dirname, "..");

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
  it("forbids URLSession.shared in custom iOS Swift modules", () => {
    const swiftFiles = walkFiles(NodePath.join(MOBILE_ROOT, "modules"), new Set([".swift"]));
    expect(swiftFiles.length).toBeGreaterThan(0);
    const violations: string[] = [];
    for (const file of swiftFiles) {
      const contents = NodeFS.readFileSync(file, "utf8");
      if (contents.includes("URLSession.shared")) {
        violations.push(NodePath.relative(MOBILE_ROOT, file));
      }
    }
    expect(violations).toEqual([]);
  });

  it("forbids reintroducing user-facing 'T3 Code' branding outside the legal attribution screen", () => {
    const srcFiles = walkFiles(NodePath.join(MOBILE_ROOT, "src"), new Set([".ts", ".tsx"]));
    const allowedRelativePaths = new Set([
      "src/features/settings/SettingsAboutRouteScreen.tsx",
      "src/mobilePrivacyAndBrandGuard.test.ts",
    ]);
    const violations: string[] = [];
    for (const file of srcFiles) {
      const rel = NodePath.relative(MOBILE_ROOT, file).replaceAll("\\", "/");
      if (rel.endsWith(".test.ts") || rel.endsWith(".test.tsx") || allowedRelativePaths.has(rel)) {
        continue;
      }
      const contents = NodeFS.readFileSync(file, "utf8");
      if (/\bT3 Code\b/.test(contents)) {
        violations.push(rel);
      }
    }
    expect(violations).toEqual([]);
  });

  it("preserves SideStore single App ID (de.zxcz.code) in app.config.ts", () => {
    const appConfig = NodeFS.readFileSync(NodePath.join(MOBILE_ROOT, "app.config.ts"), "utf8");
    expect(appConfig).toContain('iosBundleIdentifier: "de.zxcz.code"');
    expect(appConfig).toContain('androidPackage: "de.zxcz.code"');
    expect(appConfig).toContain('appName: "zxcz Code"');
  });

  it("preserves provider account email display and managed policy gating on mobile settings", () => {
    const screen = NodeFS.readFileSync(
      NodePath.join(MOBILE_ROOT, "src/features/settings/SettingsProviderAccountsRouteScreen.tsx"),
      "utf8",
    );
    expect(screen).toContain("provider.auth.email?.trim()");
    expect(screen).toContain("isManagedDriverAllowed(");
  });

  it("preserves legacy storage keys required for zero-data-loss upgrades", () => {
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
  });
});
