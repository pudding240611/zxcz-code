// @effect-diagnostics nodeBuiltinImport:off - inspects native module manifests and bridge sources on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const mobileRoot = NodePath.resolve(__dirname, "../..");
const modulesRoot = NodePath.join(mobileRoot, "modules");
const srcRoot = NodePath.join(mobileRoot, "src");

const EXTERNAL_NATIVE_MODULES = new Set(["ExpoWidgets", "ExpoDevMenu"]);

function collectFiles(directory: string, predicate: (filePath: string) => boolean): string[] {
  const results: string[] = [];
  for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = NodePath.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "Vendor" || entry.name === "nitrogen" || entry.name === "build") continue;
      results.push(...collectFiles(fullPath, predicate));
    } else if (entry.isFile() && predicate(fullPath)) {
      results.push(fullPath);
    }
  }
  return results;
}

function extractDeclaredNames(source: string): string[] {
  const names: string[] = [];
  for (const match of source.matchAll(/@ExpoModule\(\s*"([^"]+)"\s*\)/g)) {
    if (match[1]) names.push(match[1]);
  }
  for (const match of source.matchAll(/\bName\(\s*"([^"]+)"\s*\)/g)) {
    if (match[1]) names.push(match[1]);
  }
  return names;
}

function discoverDeclaredExpoModuleNames(): {
  readonly ios: Set<string>;
  readonly android: Set<string>;
} {
  const ios = new Set<string>();
  const android = new Set<string>();
  for (const file of collectFiles(modulesRoot, (path) => path.endsWith(".swift"))) {
    for (const name of extractDeclaredNames(NodeFS.readFileSync(file, "utf8"))) ios.add(name);
  }
  for (const file of collectFiles(
    modulesRoot,
    (path) => path.endsWith(".kt") && !path.includes(`${NodePath.sep}test${NodePath.sep}`),
  )) {
    for (const name of extractDeclaredNames(NodeFS.readFileSync(file, "utf8"))) android.add(name);
  }
  return { ios, android };
}

function extractStringConstants(source: string): Map<string, string> {
  const constants = new Map<string, string>();
  for (const match of source.matchAll(/\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*"([^"]+)"/g)) {
    if (match[1] && match[2]) constants.set(match[1], match[2]);
  }
  return constants;
}

function expectedPlatformsForLookup(
  file: string,
  source: string,
  matchIndex: number,
): "ios" | "android" | "both" {
  if (/\.ios\.(?:ts|tsx)$/.test(file)) return "ios";
  if (/\.android\.(?:ts|tsx)$/.test(file)) return "android";

  const contextBefore = source.slice(Math.max(0, matchIndex - 240), matchIndex);
  if (/Platform\.OS\s*===\s*"android"\s*(?:\?|&&|\)\s*\{)/.test(contextBefore)) {
    return "android";
  }
  if (/Platform\.OS\s*!==\s*"ios"\s*\)\s*return\b/.test(contextBefore)) {
    return "ios";
  }
  if (/Platform\.OS\s*===\s*"ios"\s*(?:\?|&&|\)\s*\{)/.test(contextBefore)) {
    return "ios";
  }
  if (/Platform\.OS\s*!==\s*"android"\s*\)\s*return\b/.test(contextBefore)) {
    return "android";
  }
  return "both";
}

describe("mobile native module bridge contracts", () => {
  it("resolves every local Expo module lookup in src/ against the required platform declarations", () => {
    const declared = discoverDeclaredExpoModuleNames();
    const tsSources = collectFiles(
      srcRoot,
      (file) => /\.(?:ts|tsx)$/.test(file) && !/\.test\.(?:ts|tsx)$/.test(file),
    );
    const missing: Array<{
      readonly file: string;
      readonly platform: "ios" | "android";
      readonly moduleName: string;
    }> = [];
    const dualChecked = new Set<string>();

    for (const file of tsSources) {
      const source = NodeFS.readFileSync(file, "utf8");
      const constants = extractStringConstants(source);

      for (const match of source.matchAll(
        /require(?:Optional)?Native(?:Module|View)(?:<[\s\S]*?>)?\(\s*(?:"([^"]+)"|([A-Za-z_$][A-Za-z0-9_$]*))/g,
      )) {
        const moduleName = match[1] ?? (match[2] ? constants.get(match[2]) : undefined);
        if (!moduleName || EXTERNAL_NATIVE_MODULES.has(moduleName)) continue;
        const expected = expectedPlatformsForLookup(file, source, match.index ?? 0);

        if (expected === "both") {
          dualChecked.add(moduleName);
          if (!declared.ios.has(moduleName)) {
            missing.push({
              file: NodePath.relative(mobileRoot, file),
              platform: "ios",
              moduleName,
            });
          }
          if (!declared.android.has(moduleName)) {
            missing.push({
              file: NodePath.relative(mobileRoot, file),
              platform: "android",
              moduleName,
            });
          }
        } else if (expected === "ios" && !declared.ios.has(moduleName)) {
          missing.push({ file: NodePath.relative(mobileRoot, file), platform: "ios", moduleName });
        } else if (expected === "android" && !declared.android.has(moduleName)) {
          missing.push({
            file: NodePath.relative(mobileRoot, file),
            platform: "android",
            moduleName,
          });
        }
      }
    }

    // Verify both constant-bound and dual-platform .native lookups are strictly checked on both OSes.
    expect(dualChecked.has("T3ComposerEditor")).toBe(true);
    expect(dualChecked.has("T3KeyboardCommands")).toBe(true);
    expect(dualChecked.has("T3WebSocket")).toBe(true);
    expect(missing).toEqual([]);
  });

  it("keeps expo-module.config.json class declarations and cross-platform names aligned", () => {
    const moduleDirs = NodeFS.readdirSync(modulesRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => NodePath.join(modulesRoot, entry.name));

    for (const moduleDir of moduleDirs) {
      const configPath = NodePath.join(moduleDir, "expo-module.config.json");
      if (!NodeFS.existsSync(configPath)) continue;
      const config = JSON.parse(NodeFS.readFileSync(configPath, "utf8")) as {
        readonly platforms?: ReadonlyArray<string>;
        readonly apple?: {
          readonly modules?: ReadonlyArray<string>;
          readonly appDelegateSubscribers?: ReadonlyArray<string>;
          readonly podspecPath?: string;
        };
        readonly android?: { readonly modules?: ReadonlyArray<string> };
      };

      if (config.apple?.podspecPath) {
        expect(NodeFS.existsSync(NodePath.join(moduleDir, config.apple.podspecPath))).toBe(true);
      }

      const swiftFiles = collectFiles(moduleDir, (file) => file.endsWith(".swift"));
      const swiftCorpus = swiftFiles.map((file) => NodeFS.readFileSync(file, "utf8")).join("\n");
      for (const symbol of [
        ...(config.apple?.modules ?? []),
        ...(config.apple?.appDelegateSubscribers ?? []),
      ]) {
        expect(swiftCorpus, `${moduleDir} missing Swift class ${symbol}`).toMatch(
          new RegExp(`\\bclass\\s+${symbol}\\b`),
        );
      }

      const kotlinFiles = collectFiles(
        moduleDir,
        (file) => file.endsWith(".kt") && !file.includes(`${NodePath.sep}test${NodePath.sep}`),
      );
      const kotlinCorpus = kotlinFiles.map((file) => NodeFS.readFileSync(file, "utf8")).join("\n");
      for (const fqcn of config.android?.modules ?? []) {
        const className = fqcn.split(".").at(-1)!;
        expect(kotlinCorpus, `${moduleDir} missing Kotlin class ${className}`).toMatch(
          new RegExp(`\\bclass\\s+${className}\\b`),
        );
      }

      // Cross-platform modules must expose every Swift module name on Android as well.
      if (config.platforms?.includes("apple") && config.platforms?.includes("android")) {
        const iosNames = new Set(extractDeclaredNames(swiftCorpus));
        const androidNames = new Set(extractDeclaredNames(kotlinCorpus));
        for (const name of iosNames) {
          expect(
            androidNames.has(name),
            `${moduleDir} declares Swift module ${name} without Android counterpart`,
          ).toBe(true);
        }
      }
    }
  });

  it("preserves legacy clipboard, thread-link, paste-cache, and notification-store upgrade compatibility", () => {
    const iosClipboard = NodeFS.readFileSync(
      NodePath.join(modulesRoot, "t3-composer-editor/ios/T3ComposerClipboard.swift"),
      "utf8",
    );
    expect(iosClipboard).toContain('static let fragmentType = "de.zxcz.context-fragment"');
    expect(iosClipboard).toContain('static let legacyFragmentType = "app.t3.context-fragment"');
    expect(iosClipboard).toContain('text.contains("workspace-thread://v2/")');
    expect(iosClipboard).toContain('text.contains("t3-thread://v2/")');
    expect(iosClipboard).toContain('text.contains("zxcz-code://threads/")');
    expect(iosClipboard).toContain('text.contains("https://app.t3.codes/threads/")');

    const iosEditor = NodeFS.readFileSync(
      NodePath.join(modulesRoot, "t3-composer-editor/ios/T3ComposerEditorView.swift"),
      "utf8",
    );
    expect(iosEditor).toContain(
      'private static let pastedImageDirectoryName = "zxcz-composer-paste"',
    );
    expect(iosEditor).toContain(
      'private static let legacyPastedImageDirectoryName = "t3-composer-paste"',
    );

    const androidClipboard = NodeFS.readFileSync(
      NodePath.join(
        modulesRoot,
        "t3-composer-editor/android/src/main/java/expo/modules/t3composereditor/T3ComposerEditorModule.kt",
      ),
      "utf8",
    );
    expect(androidClipboard).toContain('text.contains("workspace-thread://v2/")');
    expect(androidClipboard).toContain('text.contains("t3-thread://v2/")');
    expect(androidClipboard).toContain('text.contains("zxcz-code://threads/")');
    expect(androidClipboard).toContain('text.contains("https://app.t3.codes/threads/")');

    const androidNotifications = NodeFS.readFileSync(
      NodePath.join(
        modulesRoot,
        "t3-agent-notifications/android/src/main/java/expo/modules/t3agentnotifications/AgentNotifications.kt",
      ),
      "utf8",
    );
    expect(androidNotifications).toContain('private const val STORE = "zxcz-agent-notifications"');
    expect(androidNotifications).toContain(
      'private const val LEGACY_STORE = "t3-agent-notifications"',
    );
    expect(androidNotifications).toContain("if (editor.commit()) {");
    expect(androidNotifications).toContain("legacy.edit().clear().apply()");
    expect(androidNotifications).toContain(
      "manager(context).cancel(LEGACY_ACTIVITY_TAG, ACTIVITY_ID)",
    );
  });
});
