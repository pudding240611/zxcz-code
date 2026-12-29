// @effect-diagnostics nodeBuiltinImport:off - inspects native module manifests and bridge sources on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const mobileRoot = NodePath.resolve(__dirname, "../..");
const modulesRoot = NodePath.join(mobileRoot, "modules");
const srcRoot = NodePath.join(mobileRoot, "src");

const EXTERNAL_NATIVE_MODULES = new Set(["ExpoWidgets", "ExpoDevMenu"]);

interface ExpoModuleConfig {
  readonly platforms?: ReadonlyArray<string>;
  readonly apple?: {
    readonly modules?: ReadonlyArray<string>;
    readonly appDelegateSubscribers?: ReadonlyArray<string>;
    readonly podspecPath?: string;
  };
  readonly android?: { readonly modules?: ReadonlyArray<string> };
}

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

/** Strips line and block comments while preserving string literals. */
function stripComments(source: string): string {
  return source.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (match, literal: string | undefined) => literal ?? "",
  );
}

function extractDeclaredNames(source: string): string[] {
  const stripped = stripComments(source);
  const names: string[] = [];
  for (const match of stripped.matchAll(/@ExpoModule\(\s*"([^"]+)"\s*\)/g)) {
    if (match[1]) names.push(match[1]);
  }
  for (const match of stripped.matchAll(/\bName\(\s*"([^"]+)"\s*\)/g)) {
    if (match[1]) names.push(match[1]);
  }
  return names;
}

function matchesKotlinFqcn(source: string, fqcn: string): boolean {
  const lastDot = fqcn.lastIndexOf(".");
  if (lastDot <= 0 || lastDot === fqcn.length - 1) return false;
  const expectedPackage = fqcn.slice(0, lastDot);
  const className = fqcn.slice(lastDot + 1);
  const stripped = stripComments(source);
  const pkgMatch = /^\s*package\s+([A-Za-z0-9_.]+)/m.exec(stripped);
  if (pkgMatch?.[1] !== expectedPackage) return false;
  return new RegExp(`\\b(?:class|object)\\s+${className}\\b`).test(stripped);
}

function collectRegisteredModulesForManifest(input: {
  readonly config: ExpoModuleConfig;
  readonly swiftSources: ReadonlyArray<string>;
  readonly kotlinSources: ReadonlyArray<string>;
}): { readonly ios: Set<string>; readonly android: Set<string> } {
  const ios = new Set<string>();
  const android = new Set<string>();
  const platforms = new Set(input.config.platforms ?? []);
  const supportsApple = platforms.has("apple") || platforms.has("ios");
  const supportsAndroid = platforms.has("android");

  if (supportsApple) {
    for (const className of input.config.apple?.modules ?? []) {
      const pattern = new RegExp(`\\bclass\\s+${className}\\b`);
      const ownerSource = input.swiftSources.find((source) => pattern.test(stripComments(source)));
      if (!ownerSource) continue;
      for (const name of extractDeclaredNames(ownerSource)) ios.add(name);
    }
  }

  if (supportsAndroid) {
    for (const fqcn of input.config.android?.modules ?? []) {
      const ownerSource = input.kotlinSources.find((source) => matchesKotlinFqcn(source, fqcn));
      if (!ownerSource) continue;
      for (const name of extractDeclaredNames(ownerSource)) android.add(name);
    }
  }

  return { ios, android };
}

/**
 * Discovers only modules registered for active platforms in each `expo-module.config.json`, so
 * dropping a platform from `platforms` or misconfiguring a class/package fails verification.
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

    const config = JSON.parse(NodeFS.readFileSync(configPath, "utf8")) as ExpoModuleConfig;
    const swiftSources = collectFiles(moduleDir, (path) => path.endsWith(".swift")).map((path) =>
      NodeFS.readFileSync(path, "utf8"),
    );
    const kotlinSources = collectFiles(
      moduleDir,
      (path) => path.endsWith(".kt") && !path.includes(`${NodePath.sep}test${NodePath.sep}`),
    ).map((path) => NodeFS.readFileSync(path, "utf8"));

    const registered = collectRegisteredModulesForManifest({
      config,
      swiftSources,
      kotlinSources,
    });
    for (const name of registered.ios) ios.add(name);
    for (const name of registered.android) android.add(name);
  }

  return { ios, android };
}

function extractStringConstants(strippedSource: string): Map<string, string> {
  const constants = new Map<string, string>();
  for (const match of strippedSource.matchAll(
    /\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*"([^"]+)"/g,
  )) {
    if (match[1] && match[2]) constants.set(match[1], match[2]);
  }
  return constants;
}

/**
 * Resolves which platforms a specific native lookup expression executes on, based on platform
 * filename suffixes or an immediately enclosing `Platform.OS` guard in comment-stripped code.
 */
function resolveLookupExpectedPlatforms(
  relativePath: string,
  strippedSource: string,
  lookupIndex: number,
): "ios" | "android" | "both" {
  if (/\.ios\.(?:ts|tsx)$/.test(relativePath)) return "ios";
  if (/\.android\.(?:ts|tsx)$/.test(relativePath)) return "android";

  const immediatePrefix = strippedSource.slice(Math.max(0, lookupIndex - 160), lookupIndex);
  if (
    /Platform\.OS\s*===\s*"android"\s*\?\s*$/.test(immediatePrefix) ||
    /if\s*\(\s*Platform\.OS\s*!==\s*"android"\s*\)\s*return(?:\s+[^;]+)?;\s*(?:return\s+|void\s+)?$/.test(
      immediatePrefix,
    )
  ) {
    return "android";
  }
  if (
    /Platform\.OS\s*===\s*"ios"\s*\?\s*$/.test(immediatePrefix) ||
    /if\s*\(\s*Platform\.OS\s*!==\s*"ios"\s*\)\s*return(?:\s+[^;]+)?;\s*(?:return\s+|void\s+)?$/.test(
      immediatePrefix,
    )
  ) {
    return "ios";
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
      const strippedSource = stripComments(NodeFS.readFileSync(file, "utf8"));
      const constants = extractStringConstants(strippedSource);

      for (const match of strippedSource.matchAll(
        /require(?:Optional)?Native(?:Module|View)(?:<[\s\S]*?>)?\(\s*(?:"([^"]+)"|([A-Za-z_$][A-Za-z0-9_$]*))/g,
      )) {
        const moduleName = match[1] ?? (match[2] ? constants.get(match[2]) : undefined);
        if (!moduleName || EXTERNAL_NATIVE_MODULES.has(moduleName)) continue;
        const expected = resolveLookupExpectedPlatforms(
          relativePath,
          strippedSource,
          match.index ?? 0,
        );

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
    expect(dualChecked.has("T3NativeControls")).toBe(true);
    expect(missing).toEqual([]);
  });

  it("enforces manifest platform filtering, Android FQCN package matching, and comment-free guard scoping", () => {
    const kotlinSource = `
      package expo.modules.t3composereditor
      class T3ComposerEditorModule : Module() {
        override fun definition() = ModuleDefinition { Name("T3ComposerEditor") }
      }
    `;
    const swiftSource = `
      public final class T3ComposerEditorModule: Module {
        public func definition() -> ModuleDefinition { Name("T3ComposerEditor") }
      }
    `;

    // Removing "android" from platforms excludes Android registration even when android.modules is present.
    const iosOnlyManifest = collectRegisteredModulesForManifest({
      config: {
        platforms: ["apple"],
        apple: { modules: ["T3ComposerEditorModule"] },
        android: { modules: ["expo.modules.t3composereditor.T3ComposerEditorModule"] },
      },
      swiftSources: [swiftSource],
      kotlinSources: [kotlinSource],
    });
    expect(iosOnlyManifest.ios.has("T3ComposerEditor")).toBe(true);
    expect(iosOnlyManifest.android.has("T3ComposerEditor")).toBe(false);

    // A mismatched Android package name in the manifest must not register the module.
    const wrongPackageManifest = collectRegisteredModulesForManifest({
      config: {
        platforms: ["apple", "android"],
        apple: { modules: ["T3ComposerEditorModule"] },
        android: { modules: ["expo.modules.wrongpackage.T3ComposerEditorModule"] },
      },
      swiftSources: [swiftSource],
      kotlinSources: [kotlinSource],
    });
    expect(wrongPackageManifest.android.has("T3ComposerEditor")).toBe(false);

    // Commented-out Platform.OS checks must not downgrade a shared lookup to single-platform.
    const commentedSource = stripComments(`
      // Platform.OS === "android" ?
      const native = requireOptionalNativeModule("T3ComposerEditor");
    `);
    expect(
      resolveLookupExpectedPlatforms(
        "src/native/example.ts",
        commentedSource,
        commentedSource.indexOf("requireOptionalNativeModule"),
      ),
    ).toBe("both");

    // An immediate Platform.OS ternary binds only that lookup branch to Android.
    const guardedSource = stripComments(`
      const native = Platform.OS === "android" ? requireOptionalNativeModule("T3AgentNotifications") : null;
    `);
    expect(
      resolveLookupExpectedPlatforms(
        "src/features/agent-awareness/androidNotifications.ts",
        guardedSource,
        guardedSource.indexOf("requireOptionalNativeModule"),
      ),
    ).toBe("android");
  });

  it("keeps expo-module.config.json class declarations, packages, and cross-platform names aligned", () => {
    const moduleDirs = NodeFS.readdirSync(modulesRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => NodePath.join(modulesRoot, entry.name));

    for (const moduleDir of moduleDirs) {
      const configPath = NodePath.join(moduleDir, "expo-module.config.json");
      if (!NodeFS.existsSync(configPath)) continue;
      const config = JSON.parse(NodeFS.readFileSync(configPath, "utf8")) as ExpoModuleConfig;
      const platforms = new Set(config.platforms ?? []);
      const supportsApple = platforms.has("apple") || platforms.has("ios");
      const supportsAndroid = platforms.has("android");

      if (config.apple?.podspecPath) {
        expect(NodeFS.existsSync(NodePath.join(moduleDir, config.apple.podspecPath))).toBe(true);
      }

      const swiftFiles = collectFiles(moduleDir, (file) => file.endsWith(".swift"));
      const swiftSources = swiftFiles.map((file) => NodeFS.readFileSync(file, "utf8"));
      const swiftCorpus = swiftSources.map(stripComments).join("\n");
      const registeredIosNames = new Set<string>();
      if (config.apple?.modules?.length) {
        expect(
          supportsApple,
          `${moduleDir} declares apple.modules without apple/ios platform`,
        ).toBe(true);
      }
      for (const symbol of config.apple?.modules ?? []) {
        const pattern = new RegExp(`\\bclass\\s+${symbol}\\b`);
        const owner = swiftSources.find((source) => pattern.test(stripComments(source)));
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
      if (config.android?.modules?.length) {
        expect(
          supportsAndroid,
          `${moduleDir} declares android.modules without android platform`,
        ).toBe(true);
      }
      for (const fqcn of config.android?.modules ?? []) {
        const owner = kotlinSources.find((source) => matchesKotlinFqcn(source, fqcn));
        expect(owner, `${moduleDir} missing Kotlin FQCN ${fqcn}`).toBeDefined();
        for (const name of extractDeclaredNames(owner!)) registeredAndroidNames.add(name);
      }

      if (supportsApple && supportsAndroid) {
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
