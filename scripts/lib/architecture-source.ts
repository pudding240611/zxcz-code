import ts from "typescript-legacy";

const tree = (source: string) =>
  ts.createSourceFile("source.ts", source, ts.ScriptTarget.Latest, true);
const walk = (node: ts.Node, visit: (node: ts.Node) => void): void => {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
};

export function callsIn(source: string) {
  const root = tree(source);
  const calls: Array<{ callee: string; arguments: ReadonlyArray<string>; tag?: string }> = [];
  walk(root, (node) => {
    if (!ts.isCallExpression(node)) return;
    const config = node.arguments.find(ts.isObjectLiteralExpression);
    const tag = config?.properties.find(
      (prop) => ts.isPropertyAssignment(prop) && prop.name.getText(root) === "tag",
    );
    calls.push({
      callee: node.expression.getText(root),
      arguments: node.arguments.map((arg) => arg.getText(root)),
      ...(tag !== undefined && ts.isPropertyAssignment(tag)
        ? { tag: tag.initializer.getText(root) }
        : {}),
    });
  });
  return calls;
}

export function effectBoundaryViolations(source: string) {
  const root = tree(source);
  const runners = new Set(["Effect"]);
  const managed = new Set(["ManagedRuntime"]);
  const forbiddenImports = new Set<string>();
  for (const statement of root.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    const specifier = statement.moduleSpecifier.text;
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined) continue;
    if (ts.isNamespaceImport(bindings)) {
      if (specifier === "effect/Effect") runners.add(bindings.name.text);
      if (specifier === "effect/ManagedRuntime") managed.add(bindings.name.text);
      continue;
    }
    for (const binding of bindings.elements) {
      const original = binding.propertyName?.text ?? binding.name.text;
      if (specifier === "effect" && original === "Effect") runners.add(binding.name.text);
      if (specifier === "effect" && original === "ManagedRuntime") managed.add(binding.name.text);
      if (
        (specifier === "effect/Effect" && original.startsWith("runPromise")) ||
        (specifier === "effect/ManagedRuntime" && original === "make")
      )
        forbiddenImports.add(binding.name.text);
    }
  }
  return callsIn(source)
    .map(({ callee }) => callee)
    .filter((callee) => {
      if (forbiddenImports.has(callee)) return true;
      return (
        [...runners].some((name) =>
          new RegExp(`^${name}\\.(runPromise|runPromiseExit)$`, "u").test(callee),
        ) || [...managed].some((name) => callee === `${name}.make`)
      );
    });
}

export function featureSqlViolations(source: string) {
  const root = tree(source);
  const tables =
    /\b(?:optimization_proposal\w*|cross_project_memor\w*|workflow_(?:runs|steps|lesson_observations|waits)|server_update\w*|antigravity_quota_observations)\b/giu;
  const violations: string[] = [];
  walk(root, (node) => {
    if (ts.isTaggedTemplateExpression(node) || ts.isStringLiteral(node)) {
      const text = node.getText(root);
      if (/\b(?:SELECT|UPDATE|INSERT|DELETE|REPLACE)\b/iu.test(text)) {
        violations.push(...[...text.matchAll(tables)].map(([name]) => name));
      }
    }
  });
  return violations;
}

export function mcpWriteHints(source: string) {
  const root = tree(source);
  const readonlyNames = new Set<string>();
  walk(root, (node) => {
    if (
      !ts.isCallExpression(node) ||
      !ts.isPropertyAccessExpression(node.expression) ||
      node.expression.name.text !== "annotate"
    )
      return;
    const [marker, value] = node.arguments;
    if (marker?.getText(root) !== "Tool.Readonly" || value?.kind !== ts.SyntaxKind.TrueKeyword)
      return;
    let cursor = node.expression.expression;
    while (ts.isCallExpression(cursor) && ts.isPropertyAccessExpression(cursor.expression)) {
      if (cursor.expression.getText(root) === "Tool.make") {
        const [name] = cursor.arguments;
        if (name && ts.isStringLiteral(name)) readonlyNames.add(name.text);
        return;
      }
      cursor = cursor.expression.expression;
    }
  });
  return readonlyNames;
}

export function mcpWriteHandlers(source: string) {
  const root = tree(source);
  const writes = new Set<string>();
  walk(root, (node) => {
    if (!ts.isPropertyAssignment(node) || !ts.isCallExpression(node.initializer)) return;
    const declaration = node.initializer.expression.getText(root);
    if (!/^McpToolAccess\.(?:writes\w*|actsAsCaller|startsThreads|either)$/u.test(declaration))
      return;
    if (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) writes.add(node.name.text);
  });
  return writes;
}
