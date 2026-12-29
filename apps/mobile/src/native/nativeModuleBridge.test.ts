// @effect-diagnostics nodeBuiltinImport:off - inspects native module manifests and bridge sources on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const mobileRoot = NodePath.resolve(__dirname, "../..");
const modulesRoot = NodePath.join(mobileRoot, "modules");
const srcRoot = NodePath.join(mobileRoot, "src");

const EXTERNAL_NATIVE_MODULES = new Set(["ExpoWidgets", "ExpoDevMenu"]);

/**
 * Shared (non-.ios/.android) files that intentionally gate their native lookup on a single
 * platform. Every other shared or `.native` lookup is verified against BOTH iOS and Android.
 */
const SINGLE_PLATFORM_SHARED_FILES: Readonly<
  Record<string, { readonly platform: "ios" | "android"; readonly guardPattern: RegExp }>
> = {
  "src/App.tsx": {
    platform: "android",
    guardPattern: /Platform\.OS\s*!==\s*"android"/,
  },
  "src/features/agent-awareness/androidNotifications.ts": {
    platform: "android",
    guardPattern: /Platform\.OS\s*===\s*"android"/,
  },
  "src/features/threads/useMessageTimeFormatter.ts": {
    platform: "android",
    guardPattern: /Platform\.OS\s*!==\s*"android"/,
  },
  "src/lib/protectedData.ts": {
    platform: "ios",
    guardPattern: /Platform\.OS\s*!==\s*"ios"/,
  },
  "src/lib/videoAudioSession.ts": {
    platform: "ios",
    guardPattern: /Platform\.OS\s*!==\s*"ios"/,
  },
  "src/native/NativeScrollViewMarker.tsx": {
    platform: "ios",
    guardPattern: /Platform\.OS\s*===\s*"ios"/,
  },
};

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

/**
 * Discovers only modules actually registered in each `expo-module.config.json`, so removing an
 * entry from `apple.modules` or `android.modules` causes platform bridge verification to fail.
 */
function discoverRegisteredExpoModuleNames(): {
  readonly ios: Set<string>;
  readonly android: Set<string>;
} {
  const ios = new Set<string>();
  const android = new Set<string>();

  for (const entry of NodeFS.readdirSync(modulesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const moduleDir = NodePath.join(modulesRoot, entry.name);
    const configPath = NodePath.join(moduleDir, "expo-module.config.json");
    if (!NodeFS.existsSync(configPath)) continue;

    const config = JSON.parse(NodeFS.readFileSync(configPath, "utf8")) as {
      readonly apple?: { readonly modules?: ReadonlyArray<string> };
      readonly android?: { readonly modules?: ReadonlyArray<string> };
    };

    const swiftSources = collectFiles(moduleDir, (path) => path.endsWith(".swift")).map((path) =>
      NodeFS.readFileSync(path, "utf8"),
    );
    for (const className of config.apple?.modules ?? []) {
      const pattern = new RegExp(`\\bclass\\s+${className}\\b`);
      const ownerSource = swiftSources.find((source) => pattern.test(source));
      if (!ownerSource) continue;
      for (const name of extractDeclaredNames(ownerSource)) ios.add(name);
    }

    const kotlinSources = collectFiles(
      moduleDir,
      (path) => path.endsWith(".kt") && !path.includes(`${NodePath.sep}test${NodePath.sep}`),
    ).map((path) => NodeFS.readFileSync(path, "utf8"));
    for (const fqcn of config.android?.modules ?? []) {
      const className = fqcn.split(".").at(-1)!;
      const pattern = new RegExp(`\\bclass\\s+${className}\\b`);
      const ownerSource = kotlinSources.find((source) => pattern.test(source));
      if (!ownerSource) continue;
      for (const name of extractDeclaredNames(ownerSource)) android.add(name);
    }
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

function expectedPlatformsForFile(
  relativePath: string,
  source: string,
): "ios" | "android" | "both" {
  if (/\.ios\.(?:ts|tsx)$/.test(relativePath)) return "ios";
  if (/\.android\.(?:ts|tsx)$/.test(relativePath)) return "android";
  const singlePlatform = SINGLE_PLATFORM_SHARED_FILES[relativePath];
  if (singlePlatform) {
    expect(source, `${relativePath} must keep its Platform.OS guard`).toMatch(
      singlePlatform.guardPattern,
    );
    return singlePlatform.platform;
  }
  return "both";
}

describe("mobile native module bridge contracts", () => {
  it("resolves every local Expo module lookup in src/ against registered per-platform manifests", () => {
    const registered = discoverRegisteredExpoModuleNames();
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
      const relativePath = NodePath.relative(mobileRoot, file).split(NodePath.sep).join("/");
      const source = NodeFS.readFileSync(file, "utf8");
      const constants = extractStringConstants(source);
      const expected = expectedPlatformsForFile(relativePath, source);

      for (const match of source.matchAll(
        /require(?:Optional)?Native(?:Module|View)(?:<[\s\S]*?>)?\(\s*(?:"([^"]+)"|([A-Za-z_$][A-Za-z0-9_$]*))/g,
      )) {
        const moduleName = match[1] ?? (match[2] ? constants.get(match[2]) : undefined);
        if (!moduleName || EXTERNAL_NATIVE_MODULES.has(moduleName)) continue;

        if (expected === "both") {
          dualChecked.add(moduleName);
          if (!registered.ios.has(moduleName)) {
            missing.push({ file: relativePath, platform: "ios", moduleName });
          }
          if (!registered.android.has(moduleName)) {
            missing.push({ file: relativePath, platform: "android", moduleName });
          }
        } else if (expected === "ios" && !registered.ios.has(moduleName)) {
          missing.push({ file: relativePath, platform: "ios", moduleName });
        } else if (expected === "android" && !registered.android.has(moduleName)) {
          missing.push({ file: relativePath, platform: "android", moduleName });
        }
      }
    }

    // Verify constant-bound and dual-platform .native lookups are strictly checked on both OSes.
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
      const swiftSources = swiftFiles.map((file) => NodeFS.readFileSync(file, "utf8"));
      const swiftCorpus = swiftSources.join("\n");
      const registeredIosNames = new Set<string>();
      for (const symbol of config.apple?.modules ?? []) {
        const pattern = new RegExp(`\\bclass\\s+${symbol}\\b`);
        const owner = swiftSources.find((source) => pattern.test(source));
        expect(owner, `${moduleDir} missing Swift class ${symbol}`).toBeDefined();
        for (const name of extractDeclaredNames(owner!)) registeredIosNames.add(name);
      }
      for (const symbol of config.apple?.appDelegateSubscribers ?? []) {
        expect(swiftCorpus, `${moduleDir} missing Swift subscriber ${symbol}`).toMatch(
          new RegExp(`\\bclass\\s+${symbol}\\b`),
        );
      }

      const kotlinFiles = collectFiles(
        moduleDir,
        (file) => file.endsWith(".kt") && !file.includes(`${NodePath.sep}test${NodePath.sep}`),
      );
      const kotlinSources = kotlinFiles.map((file) => NodeFS.readFileSync(file, "utf8"));
      const registeredAndroidNames = new Set<string>();
      for (const fqcn of config.android?.modules ?? []) {
        const className = fqcn.split(".").at(-1)!;
        const pattern = new RegExp(`\\bclass\\s+${className}\\b`);
        const owner = kotlinSources.find((source) => pattern.test(source));
        expect(owner, `${moduleDir} missing Kotlin class ${className}`).toBeDefined();
        for (const name of extractDeclaredNames(owner!)) registeredAndroidNames.add(name);
      }

      if (config.platforms?.includes("apple") && config.platforms?.includes("android")) {
        for (const name of registeredIosNames) {
          expect(
            registeredAndroidNames.has(name),
            `${moduleDir} registers Swift module ${name} without Android manifest registration`,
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
