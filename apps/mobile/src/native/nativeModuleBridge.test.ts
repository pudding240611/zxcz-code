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

function unwrapExpression(node: AstNode): AstNode {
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

interface PlatformBindings {
  readonly named: ReadonlySet<string>;
  readonly namespaces: ReadonlySet<string>;
}

function collectReactNativePlatformBindings(ast: AstNode): PlatformBindings {
  const named = new Set<string>();
  const namespaces = new Set<string>();
  const program = isAstNode(ast.program) ? ast.program : ast;
  const body = Array.isArray(program.body) ? program.body : [];
  for (const stmt of body) {
    if (
      !isAstNode(stmt) ||
      stmt.type !== "ImportDeclaration" ||
      stmt.importKind === "type" ||
      !isAstNode(stmt.source) ||
      stmt.source.type !== "StringLiteral" ||
      stmt.source.value !== "react-native" ||
      !Array.isArray(stmt.specifiers)
    ) {
      continue;
    }
    for (const spec of stmt.specifiers) {
      if (!isAstNode(spec) || spec.importKind === "type") continue;
      if (
        spec.type === "ImportSpecifier" &&
        isAstNode(spec.imported) &&
        spec.imported.type === "Identifier" &&
        spec.imported.name === "Platform" &&
        isAstNode(spec.local) &&
        spec.local.type === "Identifier" &&
        typeof spec.local.name === "string"
      ) {
        named.add(spec.local.name);
      } else if (
        spec.type === "ImportNamespaceSpecifier" &&
        isAstNode(spec.local) &&
        spec.local.type === "Identifier" &&
        typeof spec.local.name === "string"
      ) {
        namespaces.add(spec.local.name);
      }
    }
  }
  return { named, namespaces };
}

function collectPatternBindingNames(node: AstNode, target: Set<string>): void {
  if (node.type === "Identifier" && typeof node.name === "string") {
    target.add(node.name);
    return;
  }
  if (node.type === "RestElement" && isAstNode(node.argument)) {
    collectPatternBindingNames(node.argument, target);
    return;
  }
  if (node.type === "AssignmentPattern" && isAstNode(node.left)) {
    collectPatternBindingNames(node.left, target);
    return;
  }
  if (node.type === "ObjectPattern" && Array.isArray(node.properties)) {
    for (const prop of node.properties) {
      if (!isAstNode(prop)) continue;
      if (prop.type === "RestElement" && isAstNode(prop.argument)) {
        collectPatternBindingNames(prop.argument, target);
      } else if (prop.type === "ObjectProperty" && isAstNode(prop.value)) {
        collectPatternBindingNames(prop.value, target);
      }
    }
    return;
  }
  if (node.type === "ArrayPattern" && Array.isArray(node.elements)) {
    for (const elem of node.elements) {
      if (isAstNode(elem)) collectPatternBindingNames(elem, target);
    }
  }
}

function collectBlockDeclaredNames(statements: ReadonlyArray<unknown>): Set<string> {
  const declared = new Set<string>();
  for (const stmt of statements) {
    if (!isAstNode(stmt)) continue;
    if (stmt.type === "VariableDeclaration" && Array.isArray(stmt.declarations)) {
      for (const decl of stmt.declarations) {
        if (isAstNode(decl) && decl.type === "VariableDeclarator" && isAstNode(decl.id)) {
          collectPatternBindingNames(decl.id, declared);
        }
      }
    } else if (
      (stmt.type === "FunctionDeclaration" || stmt.type === "ClassDeclaration") &&
      isAstNode(stmt.id) &&
      stmt.id.type === "Identifier" &&
      typeof stmt.id.name === "string"
    ) {
      declared.add(stmt.id.name);
    }
  }
  return declared;
}

function withShadowedBindings(
  base: ReadonlySet<string>,
  additions: ReadonlySet<string>,
): ReadonlySet<string> {
  if (additions.size === 0) return base;
  const merged = new Set(base);
  for (const name of additions) merged.add(name);
  return merged;
}

function isPlatformOsAccess(
  node: AstNode,
  bindings: PlatformBindings,
  shadowed: ReadonlySet<string>,
): boolean {
  const unwrapped = unwrapExpression(node);
  if (
    unwrapped.type !== "MemberExpression" ||
    unwrapped.computed !== false ||
    !isAstNode(unwrapped.object) ||
    !isAstNode(unwrapped.property) ||
    unwrapped.property.type !== "Identifier" ||
    unwrapped.property.name !== "OS"
  ) {
    return false;
  }
  const receiver = unwrapExpression(unwrapped.object);
  if (receiver.type === "Identifier" && typeof receiver.name === "string") {
    return bindings.named.has(receiver.name) && !shadowed.has(receiver.name);
  }
  if (
    receiver.type === "MemberExpression" &&
    receiver.computed === false &&
    isAstNode(receiver.object) &&
    isAstNode(receiver.property) &&
    receiver.property.type === "Identifier" &&
    receiver.property.name === "Platform"
  ) {
    const ns = unwrapExpression(receiver.object);
    return (
      ns.type === "Identifier" &&
      typeof ns.name === "string" &&
      bindings.namespaces.has(ns.name) &&
      !shadowed.has(ns.name)
    );
  }
  return false;
}

function readSinglePlatformLiteral(node: AstNode): SinglePlatform | null {
  const unwrapped = unwrapExpression(node);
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
 * Evaluates whether a branch condition proves a single platform when true or when false.
 * Disjunctions (`cond || Platform.OS === "android"`) never narrow `whenTrue` unless every branch
 * proves the same platform.
 */
function evaluatePlatformCondition(
  node: AstNode,
  bindings: PlatformBindings,
  shadowed: ReadonlySet<string>,
): PlatformConditionEffect {
  const expr = unwrapExpression(node);
  if (expr.type === "UnaryExpression" && expr.operator === "!" && isAstNode(expr.argument)) {
    const inner = evaluatePlatformCondition(expr.argument, bindings, shadowed);
    return { whenTrue: inner.whenFalse, whenFalse: inner.whenTrue };
  }
  if (expr.type === "BinaryExpression" && isAstNode(expr.left) && isAstNode(expr.right)) {
    const platform = isPlatformOsAccess(expr.left, bindings, shadowed)
      ? readSinglePlatformLiteral(expr.right)
      : isPlatformOsAccess(expr.right, bindings, shadowed)
        ? readSinglePlatformLiteral(expr.left)
        : null;
    if (platform !== null) {
      if (expr.operator === "===" || expr.operator === "==") {
        return { whenTrue: platform, whenFalse: null };
      }
      if (expr.operator === "!==" || expr.operator === "!=") {
        return { whenTrue: null, whenFalse: platform };
      }
    }
  }
  if (expr.type === "LogicalExpression" && isAstNode(expr.left) && isAstNode(expr.right)) {
    const left = evaluatePlatformCondition(expr.left, bindings, shadowed);
    const right = evaluatePlatformCondition(expr.right, bindings, shadowed);
    if (expr.operator === "&&") {
      return {
        whenTrue: combineConjunction(left.whenTrue, right.whenTrue),
        whenFalse: combineDisjunction(left.whenFalse, right.whenFalse),
      };
    }
    if (expr.operator === "||") {
      return {
        whenTrue: combineDisjunction(left.whenTrue, right.whenTrue),
        whenFalse: combineConjunction(left.whenFalse, right.whenFalse),
      };
    }
  }
  return { whenTrue: null, whenFalse: null };
}

function narrowConstraint(
  current: SinglePlatform | null,
  added: SinglePlatform | null,
): SinglePlatform | null {
  return current ?? added;
}

function statementAlwaysExits(node: AstNode): boolean {
  if (node.type === "ReturnStatement" || node.type === "ThrowStatement") return true;
  if (node.type === "BlockStatement" && Array.isArray(node.body)) {
    return node.body.some((stmt) => isAstNode(stmt) && statementAlwaysExits(stmt));
  }
  return false;
}

function readLookupCalleeName(callee: AstNode): string | null {
  const unwrapped = unwrapExpression(callee);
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

function collectStringConstants(ast: AstNode): Map<string, string> {
  const constants = new Map<string, string>();
  const visit = (node: AstNode) => {
    if (
      node.type === "VariableDeclaration" &&
      node.kind === "const" &&
      Array.isArray(node.declarations)
    ) {
      for (const decl of node.declarations) {
        if (
          isAstNode(decl) &&
          decl.type === "VariableDeclarator" &&
          isAstNode(decl.id) &&
          decl.id.type === "Identifier" &&
          typeof decl.id.name === "string" &&
          isAstNode(decl.init)
        ) {
          const init = unwrapExpression(decl.init);
          if (init.type === "StringLiteral" && typeof init.value === "string") {
            constants.set(decl.id.name, init.value);
          }
        }
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "loc" || key === "start" || key === "end") continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isAstNode(item)) visit(item);
        }
      } else if (isAstNode(value)) {
        visit(value);
      }
    }
  };
  visit(ast);
  return constants;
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

  const constants = collectStringConstants(ast);
  const platformBindings = collectReactNativePlatformBindings(ast);
  const fileConstraint: SinglePlatform | null = /\.ios\.(?:ts|tsx)$/.test(relativePath)
    ? "ios"
    : /\.android\.(?:ts|tsx)$/.test(relativePath)
      ? "android"
      : null;
  const lookups: NativeLookupOccurrence[] = [];

  const walk = (
    node: AstNode,
    constraint: SinglePlatform | null,
    shadowed: ReadonlySet<string>,
  ) => {
    if (node.type === "CallExpression" && isAstNode(node.callee) && Array.isArray(node.arguments)) {
      const calleeName = readLookupCalleeName(node.callee);
      if (calleeName && NATIVE_LOOKUP_CALLEES.has(calleeName) && isAstNode(node.arguments[0])) {
        const firstArg = unwrapExpression(node.arguments[0]);
        const moduleName =
          firstArg.type === "StringLiteral" && typeof firstArg.value === "string"
            ? firstArg.value
            : firstArg.type === "Identifier" && typeof firstArg.name === "string"
              ? constants.get(firstArg.name)
              : undefined;
        if (moduleName && !EXTERNAL_NATIVE_MODULES.has(moduleName)) {
          lookups.push({ moduleName, expected: constraint ?? "both" });
        }
      }
    }

    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression" ||
      node.type === "ObjectMethod" ||
      node.type === "ClassMethod"
    ) {
      const localShadows = new Set<string>();
      if (
        node.type === "FunctionExpression" &&
        isAstNode(node.id) &&
        node.id.type === "Identifier" &&
        typeof node.id.name === "string"
      ) {
        localShadows.add(node.id.name);
      }
      if (Array.isArray(node.params)) {
        for (const param of node.params) {
          if (isAstNode(param)) {
            const pattern =
              param.type === "TSParameterProperty" && isAstNode(param.parameter)
                ? param.parameter
                : param;
            collectPatternBindingNames(pattern, localShadows);
          }
        }
      }
      const nextShadowed = withShadowedBindings(shadowed, localShadows);
      if (Array.isArray(node.params)) {
        for (const param of node.params) {
          if (isAstNode(param)) walk(param, constraint, nextShadowed);
        }
      }
      if (isAstNode(node.body)) walk(node.body, constraint, nextShadowed);
      return;
    }

    if (node.type === "CatchClause") {
      const localShadows = new Set<string>();
      if (isAstNode(node.param)) collectPatternBindingNames(node.param, localShadows);
      const nextShadowed = withShadowedBindings(shadowed, localShadows);
      if (isAstNode(node.body)) walk(node.body, constraint, nextShadowed);
      return;
    }

    if (
      (node.type === "ForStatement" ||
        node.type === "ForInStatement" ||
        node.type === "ForOfStatement") &&
      (isAstNode(node.init) || isAstNode(node.left))
    ) {
      const localShadows = new Set<string>();
      const declNode = isAstNode(node.init) ? node.init : node.left;
      if (isAstNode(declNode) && declNode.type === "VariableDeclaration") {
        for (const name of collectBlockDeclaredNames([declNode])) localShadows.add(name);
      }
      const nextShadowed = withShadowedBindings(shadowed, localShadows);
      for (const [key, value] of Object.entries(node)) {
        if (key === "loc" || key === "start" || key === "end") continue;
        if (isAstNode(value)) walk(value, constraint, nextShadowed);
      }
      return;
    }

    if (node.type === "BlockStatement" && Array.isArray(node.body)) {
      const nextShadowed = withShadowedBindings(shadowed, collectBlockDeclaredNames(node.body));
      let blockConstraint = constraint;
      for (const stmt of node.body) {
        if (!isAstNode(stmt)) continue;
        walk(stmt, blockConstraint, nextShadowed);
        if (
          stmt.type === "IfStatement" &&
          stmt.alternate == null &&
          isAstNode(stmt.test) &&
          isAstNode(stmt.consequent) &&
          statementAlwaysExits(stmt.consequent)
        ) {
          blockConstraint = narrowConstraint(
            blockConstraint,
            evaluatePlatformCondition(stmt.test, platformBindings, nextShadowed).whenFalse,
          );
        }
      }
      return;
    }

    if (
      (node.type === "IfStatement" || node.type === "ConditionalExpression") &&
      isAstNode(node.test) &&
      isAstNode(node.consequent)
    ) {
      walk(node.test, constraint, shadowed);
      const effect = evaluatePlatformCondition(node.test, platformBindings, shadowed);
      walk(node.consequent, narrowConstraint(constraint, effect.whenTrue), shadowed);
      if (isAstNode(node.alternate)) {
        walk(node.alternate, narrowConstraint(constraint, effect.whenFalse), shadowed);
      }
      return;
    }

    if (node.type === "LogicalExpression" && isAstNode(node.left) && isAstNode(node.right)) {
      walk(node.left, constraint, shadowed);
      const effect = evaluatePlatformCondition(node.left, platformBindings, shadowed);
      if (node.operator === "&&") {
        walk(node.right, narrowConstraint(constraint, effect.whenTrue), shadowed);
      } else if (node.operator === "||") {
        walk(node.right, narrowConstraint(constraint, effect.whenFalse), shadowed);
      } else {
        walk(node.right, constraint, shadowed);
      }
      return;
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === "loc" || key === "start" || key === "end") continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isAstNode(item)) walk(item, constraint, shadowed);
        }
      } else if (isAstNode(value)) {
        walk(value, constraint, shadowed);
      }
    }
  };

  walk(ast, fileConstraint, new Set());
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
    expect(dualChecked.has("T3ComposerEditor")).toBe(true);
    expect(dualChecked.has("T3KeyboardCommands")).toBe(true);
    expect(dualChecked.has("T3WebSocket")).toBe(true);
    expect(dualChecked.has("T3NativeControls")).toBe(true);
    expect(missing).toEqual([]);
  });

  it("enforces manifest platform filtering, Android FQCN package matching, and AST guard scoping", () => {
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

    // Disjunctive guards (`cond || Platform.OS === "android"`) can run on iOS too -> must stay "both".
    expect(
      extractNativeLookupsFromSource(
        "src/native/example.ts",
        `
        import { Platform } from "react-native";
        const native = Constants.expoConfig !== null || Platform.OS === "android"
          ? requireOptionalNativeModule("T3AgentNotifications")
          : null;
        if (Constants.expoConfig !== null || Platform.OS === "android") {
          requireNativeViewManager("T3AgentNotifications");
        }
        `,
      ),
    ).toEqual([
      { moduleName: "T3AgentNotifications", expected: "both" },
      { moduleName: "T3AgentNotifications", expected: "both" },
    ]);

    // Shadowed `Platform` (parameter or local destructuring) or non-react-native `Platform` must stay "both".
    const shadowedLookups = extractNativeLookupsFromSource(
      "src/native/example.ts",
      `
      import { Platform } from "react-native";
      function withParam(Platform: { OS: string }) {
        if (Platform.OS === "android") {
          requireOptionalNativeModule("T3AgentNotifications");
        }
      }
      function withDestructured(input: { Platform: { OS: string } }) {
        const { Platform } = input;
        return Platform.OS === "android"
          ? requireOptionalNativeModule("T3AgentNotifications")
          : null;
      }
      `,
    );
    expect(shadowedLookups).toEqual([
      { moduleName: "T3AgentNotifications", expected: "both" },
      { moduleName: "T3AgentNotifications", expected: "both" },
    ]);
    // Confirming against real manifests: T3AgentNotifications is Android-only, so shadowed lookup catches missing iOS.
    const registered = discoverRegisteredExpoModuleNames();
    expect(
      shadowedLookups.some(
        (lookup) => lookup.expected === "both" && !registered.ios.has(lookup.moduleName),
      ),
    ).toBe(true);

    expect(
      extractNativeLookupsFromSource(
        "src/native/noImport.ts",
        `
        if (Platform.OS === "android") {
          requireOptionalNativeModule("T3AgentNotifications");
        }
        `,
      ),
    ).toEqual([{ moduleName: "T3AgentNotifications", expected: "both" }]);

    // Commented-out guards and completed if-blocks must not narrow a subsequent lookup.
    expect(
      extractNativeLookupsFromSource(
        "src/native/example.ts",
        `
        import { Platform } from "react-native";
        // Platform.OS === "android" ?
        if (Platform.OS === "android") { console.log("android"); }
        const native = requireOptionalNativeModule("T3ComposerEditor");
        `,
      ),
    ).toEqual([{ moduleName: "T3ComposerEditor", expected: "both" }]);

    // Valid react-native named, aliased, and namespace imports narrow only their guarded branch.
    expect(
      extractNativeLookupsFromSource(
        "src/features/agent-awareness/androidNotifications.ts",
        `
        import { Platform, Platform as RNPlatform } from "react-native";
        import * as RN from "react-native";
        const a = Platform.OS === "android" ? requireOptionalNativeModule("T3AgentNotifications") : null;
        const b = Constants.expoConfig !== null && RNPlatform.OS === "android" && requireNativeModule("T3AgentNotifications");
        function run() {
          if (RN.Platform.OS !== "android") return;
          return requireNativeModule("T3AgentNotifications");
        }
        `,
      ),
    ).toEqual([
      { moduleName: "T3AgentNotifications", expected: "android" },
      { moduleName: "T3AgentNotifications", expected: "android" },
      { moduleName: "T3AgentNotifications", expected: "android" },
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
