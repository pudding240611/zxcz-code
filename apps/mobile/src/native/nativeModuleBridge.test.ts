// @effect-diagnostics nodeBuiltinImport:off - inspects native module manifests and bridge sources on disk.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const mobileRoot = NodePath.resolve(__dirname, "../..");
const modulesRoot = NodePath.join(mobileRoot, "modules");
const srcRoot = NodePath.join(mobileRoot, "src");

const requireFromMobile = NodeModule.createRequire(import.meta.url);
const babel = requireFromMobile("@babel/core") as {
  readonly parseSync: (code: string, options: Record<string, unknown>) => AstNode | null;
  readonly traverse: (
    ast: AstNode,
    visitors: { readonly CallExpression: (path: BabelNodePath) => void },
  ) => void;
};

const EXTERNAL_NATIVE_MODULES = new Set(["ExpoWidgets", "ExpoDevMenu"]);
const NATIVE_LOOKUP_CALLEES = new Set([
  "requireNativeModule",
  "requireOptionalNativeModule",
  "requireNativeView",
  "requireNativeViewManager",
]);

type SinglePlatform = "ios" | "android";

interface AstNode {
  readonly type: string;
  readonly [key: string]: unknown;
}

interface BabelBinding {
  readonly kind: string;
  readonly path: BabelNodePath;
}

interface BabelScope {
  readonly getBinding: (name: string) => BabelBinding | undefined;
}

interface BabelNodePath {
  readonly node: AstNode;
  readonly parentPath: BabelNodePath | null;
  readonly scope: BabelScope;
  readonly get: (key: string) => BabelNodePath | ReadonlyArray<BabelNodePath>;
}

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

/** Strips line and block comments while preserving string literals (for Swift/Kotlin scanning). */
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

function isAstNode(value: unknown): value is AstNode {
  return typeof value === "object" && value !== null && typeof (value as AstNode).type === "string";
}

function unwrapNode(node: AstNode): AstNode {
  let current = node;
  while (
    current.type === "ParenthesizedExpression" ||
    current.type === "TSAsExpression" ||
    current.type === "TSNonNullExpression" ||
    current.type === "TSSatisfiesExpression"
  ) {
    if (!isAstNode(current.expression)) break;
    current = current.expression;
  }
  return current;
}

function getChildPath(path: BabelNodePath, key: string): BabelNodePath | null {
  const child = path.get(key);
  if (Array.isArray(child)) return null;
  const single = child as BabelNodePath;
  return single?.node ? single : null;
}

function getChildPaths(path: BabelNodePath, key: string): ReadonlyArray<BabelNodePath> {
  const child = path.get(key);
  return Array.isArray(child) ? (child as ReadonlyArray<BabelNodePath>) : [];
}

function unwrapPath(path: BabelNodePath): BabelNodePath {
  let current = path;
  while (
    current.node.type === "ParenthesizedExpression" ||
    current.node.type === "TSAsExpression" ||
    current.node.type === "TSNonNullExpression" ||
    current.node.type === "TSSatisfiesExpression"
  ) {
    const inner = getChildPath(current, "expression");
    if (!inner) break;
    current = inner;
  }
  return current;
}

function isReactNativePlatformBinding(
  scope: BabelScope,
  name: string,
  kind: "named" | "namespace",
): boolean {
  const binding = scope.getBinding(name);
  if (!binding || binding.kind !== "module") return false;
  const decl = binding.path.parentPath?.node;
  if (
    !decl ||
    decl.type !== "ImportDeclaration" ||
    decl.importKind === "type" ||
    !isAstNode(decl.source) ||
    decl.source.type !== "StringLiteral" ||
    decl.source.value !== "react-native"
  ) {
    return false;
  }
  const spec = binding.path.node;
  if (spec.importKind === "type") return false;
  if (kind === "named") {
    return (
      spec.type === "ImportSpecifier" &&
      isAstNode(spec.imported) &&
      spec.imported.type === "Identifier" &&
      spec.imported.name === "Platform"
    );
  }
  return spec.type === "ImportNamespaceSpecifier";
}

function isPlatformOsAccess(path: BabelNodePath): boolean {
  const unwrapped = unwrapPath(path);
  const node = unwrapped.node;
  if (
    node.type !== "MemberExpression" ||
    node.computed !== false ||
    !isAstNode(node.property) ||
    node.property.type !== "Identifier" ||
    node.property.name !== "OS"
  ) {
    return false;
  }
  const objectPath = getChildPath(unwrapped, "object");
  if (!objectPath) return false;
  const receiver = unwrapPath(objectPath);
  if (receiver.node.type === "Identifier" && typeof receiver.node.name === "string") {
    return isReactNativePlatformBinding(receiver.scope, receiver.node.name, "named");
  }
  if (
    receiver.node.type === "MemberExpression" &&
    receiver.node.computed === false &&
    isAstNode(receiver.node.property) &&
    receiver.node.property.type === "Identifier" &&
    receiver.node.property.name === "Platform"
  ) {
    const nsPath = getChildPath(receiver, "object");
    if (!nsPath) return false;
    const ns = unwrapPath(nsPath);
    return (
      ns.node.type === "Identifier" &&
      typeof ns.node.name === "string" &&
      isReactNativePlatformBinding(ns.scope, ns.node.name, "namespace")
    );
  }
  return false;
}

function readSinglePlatformLiteral(node: AstNode): SinglePlatform | null {
  const unwrapped = unwrapNode(node);
  if (unwrapped.type !== "StringLiteral") return null;
  if (unwrapped.value === "ios" || unwrapped.value === "android") return unwrapped.value;
  return null;
}

interface PlatformConditionEffect {
  readonly whenTrue: SinglePlatform | null;
  readonly whenFalse: SinglePlatform | null;
}

function combineConjunction(
  left: SinglePlatform | null,
  right: SinglePlatform | null,
): SinglePlatform | null {
  if (left === null) return right;
  if (right === null) return left;
  return left === right ? left : null;
}

function combineDisjunction(
  left: SinglePlatform | null,
  right: SinglePlatform | null,
): SinglePlatform | null {
  return left !== null && left === right ? left : null;
}

/**
 * Evaluates whether a branch condition proves a single platform when true or when false, using
 * Babel's live lexical Scope at the condition node so shadowed or non-react-native `Platform`
 * identifiers never narrow platform checks.
 */
function evaluatePlatformCondition(path: BabelNodePath): PlatformConditionEffect {
  const expr = unwrapPath(path);
  const node = expr.node;
  if (node.type === "UnaryExpression" && node.operator === "!") {
    const arg = getChildPath(expr, "argument");
    if (arg) {
      const inner = evaluatePlatformCondition(arg);
      return { whenTrue: inner.whenFalse, whenFalse: inner.whenTrue };
    }
  }
  if (node.type === "BinaryExpression") {
    const left = getChildPath(expr, "left");
    const right = getChildPath(expr, "right");
    if (left && right) {
      const platform = isPlatformOsAccess(left)
        ? readSinglePlatformLiteral(right.node)
        : isPlatformOsAccess(right)
          ? readSinglePlatformLiteral(left.node)
          : null;
      if (platform !== null) {
        if (node.operator === "===" || node.operator === "==") {
          return { whenTrue: platform, whenFalse: null };
        }
        if (node.operator === "!==" || node.operator === "!=") {
          return { whenTrue: null, whenFalse: platform };
        }
      }
    }
  }
  if (node.type === "LogicalExpression") {
    const left = getChildPath(expr, "left");
    const right = getChildPath(expr, "right");
    if (left && right) {
      const leftEffect = evaluatePlatformCondition(left);
      const rightEffect = evaluatePlatformCondition(right);
      if (node.operator === "&&") {
        return {
          whenTrue: combineConjunction(leftEffect.whenTrue, rightEffect.whenTrue),
          whenFalse: combineDisjunction(leftEffect.whenFalse, rightEffect.whenFalse),
        };
      }
      if (node.operator === "||") {
        return {
          whenTrue: combineDisjunction(leftEffect.whenTrue, rightEffect.whenTrue),
          whenFalse: combineConjunction(leftEffect.whenFalse, rightEffect.whenFalse),
        };
      }
    }
  }
  return { whenTrue: null, whenFalse: null };
}

function statementAlwaysExits(node: AstNode): boolean {
  if (node.type === "ReturnStatement" || node.type === "ThrowStatement") return true;
  if (node.type === "BlockStatement" && Array.isArray(node.body)) {
    return node.body.some((stmt) => isAstNode(stmt) && statementAlwaysExits(stmt));
  }
  return false;
}

function readLookupCalleeName(callee: AstNode): string | null {
  const unwrapped = unwrapNode(callee);
  if (unwrapped.type === "Identifier" && typeof unwrapped.name === "string") {
    return unwrapped.name;
  }
  if (
    unwrapped.type === "MemberExpression" &&
    unwrapped.computed === false &&
    isAstNode(unwrapped.property) &&
    unwrapped.property.type === "Identifier" &&
    typeof unwrapped.property.name === "string"
  ) {
    return unwrapped.property.name;
  }
  return null;
}

function resolveLookupModuleName(callPath: BabelNodePath): string | undefined {
  const args = callPath.node.arguments;
  if (!Array.isArray(args) || !isAstNode(args[0])) return undefined;
  const firstArg = unwrapNode(args[0]);
  if (firstArg.type === "StringLiteral" && typeof firstArg.value === "string") {
    return firstArg.value;
  }
  if (firstArg.type === "Identifier" && typeof firstArg.name === "string") {
    const binding = callPath.scope.getBinding(firstArg.name);
    if (
      binding?.kind === "const" &&
      binding.path.node.type === "VariableDeclarator" &&
      isAstNode(binding.path.node.init)
    ) {
      const init = unwrapNode(binding.path.node.init);
      if (init.type === "StringLiteral" && typeof init.value === "string") {
        return init.value;
      }
    }
  }
  return undefined;
}

function resolveEnclosingPlatformConstraint(
  callPath: BabelNodePath,
  fileConstraint: SinglePlatform | null,
): SinglePlatform | null {
  if (fileConstraint !== null) return fileConstraint;

  let constraint: SinglePlatform | null = null;
  let childPath: BabelNodePath = callPath;
  let parentPath: BabelNodePath | null = callPath.parentPath;

  while (parentPath !== null && constraint === null) {
    const parent = parentPath.node;
    if (parent.type === "IfStatement" || parent.type === "ConditionalExpression") {
      const testPath = getChildPath(parentPath, "test");
      if (testPath) {
        if (childPath.node === parent.consequent) {
          constraint = evaluatePlatformCondition(testPath).whenTrue;
        } else if (childPath.node === parent.alternate) {
          constraint = evaluatePlatformCondition(testPath).whenFalse;
        }
      }
    } else if (parent.type === "LogicalExpression" && childPath.node === parent.right) {
      const leftPath = getChildPath(parentPath, "left");
      if (leftPath) {
        if (parent.operator === "&&") {
          constraint = evaluatePlatformCondition(leftPath).whenTrue;
        } else if (parent.operator === "||") {
          constraint = evaluatePlatformCondition(leftPath).whenFalse;
        }
      }
    } else if (parent.type === "BlockStatement" || parent.type === "SwitchCase") {
      const listKey = parent.type === "BlockStatement" ? "body" : "consequent";
      for (const stmtPath of getChildPaths(parentPath, listKey)) {
        if (stmtPath.node === childPath.node) break;
        if (
          stmtPath.node.type === "IfStatement" &&
          stmtPath.node.alternate == null &&
          isAstNode(stmtPath.node.consequent) &&
          statementAlwaysExits(stmtPath.node.consequent)
        ) {
          const testPath = getChildPath(stmtPath, "test");
          if (testPath) {
            constraint = evaluatePlatformCondition(testPath).whenFalse;
            if (constraint !== null) break;
          }
        }
      }
    }
    childPath = parentPath;
    parentPath = parentPath.parentPath;
  }

  return constraint;
}

interface NativeLookupOccurrence {
  readonly moduleName: string;
  readonly expected: SinglePlatform | "both";
}

function extractNativeLookupsFromSource(
  relativePath: string,
  source: string,
): ReadonlyArray<NativeLookupOccurrence> {
  const ast = babel.parseSync(source, {
    filename: relativePath,
    configFile: false,
    babelrc: false,
    parserOpts: { plugins: ["typescript", "jsx"] },
  });
  if (!ast) return [];

  const fileConstraint: SinglePlatform | null = /\.ios\.(?:ts|tsx)$/.test(relativePath)
    ? "ios"
    : /\.android\.(?:ts|tsx)$/.test(relativePath)
      ? "android"
      : null;
  const lookups: NativeLookupOccurrence[] = [];

  babel.traverse(ast, {
    CallExpression(callPath) {
      if (!isAstNode(callPath.node.callee)) return;
      const calleeName = readLookupCalleeName(callPath.node.callee);
      if (!calleeName || !NATIVE_LOOKUP_CALLEES.has(calleeName)) return;
      const moduleName = resolveLookupModuleName(callPath);
      if (!moduleName || EXTERNAL_NATIVE_MODULES.has(moduleName)) return;
      const expected = resolveEnclosingPlatformConstraint(callPath, fileConstraint) ?? "both";
      lookups.push({ moduleName, expected });
    },
  });

  return lookups;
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
      readonly platform: SinglePlatform;
      readonly moduleName: string;
    }> = [];
    const dualChecked = new Set<string>();

    for (const file of tsSources) {
      const relativePath = NodePath.relative(mobileRoot, file).split(NodePath.sep).join("/");
      const source = NodeFS.readFileSync(file, "utf8");

      for (const lookup of extractNativeLookupsFromSource(relativePath, source)) {
        if (lookup.expected === "both") {
          dualChecked.add(lookup.moduleName);
          if (!registered.ios.has(lookup.moduleName)) {
            missing.push({ file: relativePath, platform: "ios", moduleName: lookup.moduleName });
          }
          if (!registered.android.has(lookup.moduleName)) {
            missing.push({
              file: relativePath,
              platform: "android",
              moduleName: lookup.moduleName,
            });
          }
        } else if (lookup.expected === "ios" && !registered.ios.has(lookup.moduleName)) {
          missing.push({ file: relativePath, platform: "ios", moduleName: lookup.moduleName });
        } else if (lookup.expected === "android" && !registered.android.has(lookup.moduleName)) {
          missing.push({ file: relativePath, platform: "android", moduleName: lookup.moduleName });
        }
      }
    }

    // Verify constant-bound and dual-platform .native lookups are strictly checked on both OSes.
    expect(dualChecked.has("ZxczComposerEditor")).toBe(true);
    expect(dualChecked.has("ZxczKeyboardCommands")).toBe(true);
    expect(dualChecked.has("ZxczWebSocket")).toBe(true);
    expect(dualChecked.has("ZxczNativeControls")).toBe(true);
    expect(missing).toEqual([]);
  });

  it("enforces manifest platform filtering, Android FQCN package matching, and Babel Scope guard analysis", () => {
    const kotlinSource = `
      package expo.modules.t3composereditor
      class ZxczComposerEditorModule : Module() {
        override fun definition() = ModuleDefinition { Name("ZxczComposerEditor") }
      }
    `;
    const swiftSource = `
      public final class ZxczComposerEditorModule: Module {
        public func definition() -> ModuleDefinition { Name("ZxczComposerEditor") }
      }
    `;

    // Removing "android" from platforms excludes Android registration even when android.modules is present.
    const iosOnlyManifest = collectRegisteredModulesForManifest({
      config: {
        platforms: ["apple"],
        apple: { modules: ["ZxczComposerEditorModule"] },
        android: { modules: ["expo.modules.t3composereditor.ZxczComposerEditorModule"] },
      },
      swiftSources: [swiftSource],
      kotlinSources: [kotlinSource],
    });
    expect(iosOnlyManifest.ios.has("ZxczComposerEditor")).toBe(true);
    expect(iosOnlyManifest.android.has("ZxczComposerEditor")).toBe(false);

    // A mismatched Android package name in the manifest must not register the module.
    const wrongPackageManifest = collectRegisteredModulesForManifest({
      config: {
        platforms: ["apple", "android"],
        apple: { modules: ["ZxczComposerEditorModule"] },
        android: { modules: ["expo.modules.wrongpackage.ZxczComposerEditorModule"] },
      },
      swiftSources: [swiftSource],
      kotlinSources: [kotlinSource],
    });
    expect(wrongPackageManifest.android.has("ZxczComposerEditor")).toBe(false);

    // Disjunctive guards (`cond || Platform.OS === "android"`) can run on iOS too -> must stay "both".
    expect(
      extractNativeLookupsFromSource(
        "src/native/example.ts",
        `
        import { Platform } from "react-native";
        const native = Constants.expoConfig !== null || Platform.OS === "android"
          ? requireOptionalNativeModule("ZxczAgentNotifications")
          : null;
        if (Constants.expoConfig !== null || Platform.OS === "android") {
          requireNativeViewManager("ZxczAgentNotifications");
        }
        `,
      ),
    ).toEqual([
      { moduleName: "ZxczAgentNotifications", expected: "both" },
      { moduleName: "ZxczAgentNotifications", expected: "both" },
    ]);

    // Hoisted nested-block `var Platform`, switch-case destructuring, class private method parameter,
    // and computed method keys must all be inspected and never fooled by shadowed `Platform`.
    const trickyShadowingLookups = extractNativeLookupsFromSource(
      "src/native/example.ts",
      `
      import { Platform } from "react-native";
      function hoistedVarShadow(flag: boolean) {
        if (flag) {
          var Platform = { OS: "android" };
        }
        if (Platform.OS === "android") {
          requireOptionalNativeModule("ZxczAgentNotifications");
        }
      }
      function switchDestructureShadow(kind: number, input: { Platform: { OS: string } }) {
        switch (kind) {
          case 1: {
            const { Platform } = input;
            if (Platform.OS === "android") {
              requireOptionalNativeModule("ZxczAgentNotifications");
            }
            break;
          }
        }
      }
      class PrivateMethodShadow {
        #invoke(Platform: { OS: string }) {
          if (Platform.OS === "android") {
            requireOptionalNativeModule("ZxczAgentNotifications");
          }
        }
        [String(requireNativeModule("ZxczAgentNotifications"))]() {}
      }
      `,
    );
    expect(trickyShadowingLookups).toEqual([
      { moduleName: "ZxczAgentNotifications", expected: "both" },
      { moduleName: "ZxczAgentNotifications", expected: "both" },
      { moduleName: "ZxczAgentNotifications", expected: "both" },
      { moduleName: "ZxczAgentNotifications", expected: "both" },
    ]);
    // Confirming against real manifests: ZxczAgentNotifications is Android-only, so every shadowed/computed lookup flags missing iOS.
    const registered = discoverRegisteredExpoModuleNames();
    expect(
      trickyShadowingLookups.every(
        (lookup) => lookup.expected === "both" && !registered.ios.has(lookup.moduleName),
      ),
    ).toBe(true);

    // Unimported global `Platform` must stay "both".
    expect(
      extractNativeLookupsFromSource(
        "src/native/noImport.ts",
        `
        if (Platform.OS === "android") {
          requireOptionalNativeModule("ZxczAgentNotifications");
        }
        `,
      ),
    ).toEqual([{ moduleName: "ZxczAgentNotifications", expected: "both" }]);

    // Commented-out guards and completed if-blocks must not narrow a subsequent lookup.
    expect(
      extractNativeLookupsFromSource(
        "src/native/example.ts",
        `
        import { Platform } from "react-native";
        // Platform.OS === "android" ?
        if (Platform.OS === "android") { console.log("android"); }
        const native = requireOptionalNativeModule("ZxczComposerEditor");
        `,
      ),
    ).toEqual([{ moduleName: "ZxczComposerEditor", expected: "both" }]);

    // Valid react-native named, aliased, and namespace imports narrow only their guarded branch.
    expect(
      extractNativeLookupsFromSource(
        "src/features/agent-awareness/androidNotifications.ts",
        `
        import { Platform, Platform as RNPlatform } from "react-native";
        import * as RN from "react-native";
        const a = Platform.OS === "android" ? requireOptionalNativeModule("ZxczAgentNotifications") : null;
        const b = Constants.expoConfig !== null && RNPlatform.OS === "android" && requireNativeModule("ZxczAgentNotifications");
        function run() {
          if (RN.Platform.OS !== "android") return;
          return requireNativeModule("ZxczAgentNotifications");
        }
        `,
      ),
    ).toEqual([
      { moduleName: "ZxczAgentNotifications", expected: "android" },
      { moduleName: "ZxczAgentNotifications", expected: "android" },
      { moduleName: "ZxczAgentNotifications", expected: "android" },
    ]);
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
      NodePath.join(modulesRoot, "zxcz-composer-editor/ios/ZxczComposerClipboard.swift"),
      "utf8",
    );
    expect(iosClipboard).toContain('static let fragmentType = "de.zxcz.context-fragment"');
    expect(iosClipboard).toContain('static let legacyFragmentType = "app.t3.context-fragment"');
    expect(iosClipboard).toContain('text.contains("workspace-thread://v2/")');
    expect(iosClipboard).toContain('text.contains("t3-thread://v2/")');
    expect(iosClipboard).toContain('text.contains("zxcz-code://threads/")');
    expect(iosClipboard).toContain('text.contains("https://app.t3.codes/threads/")');

    const iosEditor = NodeFS.readFileSync(
      NodePath.join(modulesRoot, "zxcz-composer-editor/ios/ZxczComposerEditorView.swift"),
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
        "zxcz-composer-editor/android/src/main/java/expo/modules/zxczcomposereditor/ZxczComposerEditorModule.kt",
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
        "zxcz-agent-notifications/android/src/main/java/expo/modules/zxczagentnotifications/AgentNotifications.kt",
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

    const legacyWidgetHatchAliasPath = NodePath.join(
      modulesRoot,
      "zxcz-widget-expiry/android/src/main/res/values/legacy_drawable_aliases.xml",
    );
    expect(
      NodeFS.existsSync(NodePath.join(modulesRoot, "zxcz-widget-expiry/android/build.gradle")),
    ).toBe(true);
    expect(
      NodeFS.existsSync(
        NodePath.join(
          modulesRoot,
          "zxcz-widget-expiry/android/src/main/res/drawable/zxcz_widget_hatch.xml",
        ),
      ),
    ).toBe(true);
    expect(NodeFS.readFileSync(legacyWidgetHatchAliasPath, "utf8")).toContain(
      '<item name="t3_widget_hatch" type="drawable">@drawable/zxcz_widget_hatch</item>',
    );
    expect(
      NodeFS.existsSync(
        NodePath.join(
          modulesRoot,
          "zxcz-subscription-widget/android/src/main/res/drawable/t3_widget_hatch.xml",
        ),
      ),
    ).toBe(false);
  });
});
