import { ts } from "ts-morph";
import type { Codebase } from "./codebase";
import { callsIn, propertyName, type Evaluator } from "./evaluate";
import type { Site } from "./types";

export interface Setting {
  name: string;
  /** True only if the code shows that it cannot run without it. */
  required: boolean;
  /** Everywhere it is read, the code has a value of its own for when it is missing. */
  fallback: boolean;
  sites: Site[];
  files: Set<string>;
}

/** Set by the shell, the runtime or the host, so never something to ask the user for. */
const PROVIDED = /^(NODE_ENV|NODE_OPTIONS|CI|HOME|PATH|PWD|USER|SHELL|TZ|TERM|DEBUG|HOSTNAME|npm_.+|VERCEL.*|RAILWAY_.+|K_SERVICE|K_REVISION|AWS_LAMBDA_.+)$/;
const VARIABLE = /^[A-Z][A-Z0-9_]*$/;

/** Lists every environment variable that a set of files reads, directly or through a validation schema. */
export function findSettings(files: string[], code: Codebase, evaluator: Evaluator): Setting[] {
  const settings = new Map<string, Setting>();
  const add = (name: string, required: boolean, node: ts.Node, fallback = hasFallback(node)) => {
    if (!VARIABLE.test(name) || PROVIDED.test(name)) return;
    const found = settings.get(name) ?? { name, required: false, fallback: true, sites: [], files: new Set() };
    found.required ||= required;
    found.fallback &&= fallback;
    found.sites.push(code.site(node, name));
    found.files.add(node.getSourceFile().fileName);
    settings.set(name, found);
  };

  const helpers = new Set<string>();
  for (const path of files) {
    const visit = (node: ts.Node) => {
      const helper = helperAround(node);
      if (helper) helpers.add(helper);
      if (ts.isPropertyAccessExpression(node) && isEnv(node.expression)) add(node.name.text, isRequired(node), node);
      else if (ts.isElementAccessExpression(node) && isEnv(node.expression) && ts.isStringLiteralLike(node.argumentExpression)) add(node.argumentExpression.text, isRequired(node), node);
      else if (ts.isVariableDeclaration(node) && node.initializer && isEnv(node.initializer) && ts.isObjectBindingPattern(node.name)) {
        for (const item of node.name.elements) if (!item.dotDotDotToken) add(propertyName(item.propertyName ?? (item.name as ts.Identifier)) ?? "", false, item, !!item.initializer && worksAnywhere(item.initializer));
      } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && /^get(OrThrow)?$/.test(node.expression.name.text) && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]) && VARIABLE.test(node.arguments[0].text)) {
        // Read through Nest's ConfigService. Other things have a `get` too, so check what this one is.
        if (evaluator.evaluate(node).some((value) => value.kind === "env")) add(node.arguments[0].text, node.expression.name.text === "getOrThrow" || isRequired(node), node, node.arguments[1] ? worksAnywhere(node.arguments[1]) : hasFallback(node));
      } else if (ts.isCallExpression(node) && node.arguments.some((arg) => mentionsEnv(arg))) {
        // schema.parse(process.env), cleanEnv(process.env, {...}) and createEnv({ server: {...}, runtimeEnv: process.env })
        const schemas = evaluator.evaluate(node.expression).flatMap((value) => (value.kind === "external" ? callsIn(value) : []));
        for (const { args, scope } of [...schemas, { args: node.arguments, scope: {} }])
          for (const arg of args) for (const value of evaluator.evaluate(arg, [], scope)) if (value.kind === "object") readSchema(value.node, add);
      }
      ts.forEachChild(node, visit);
    };
    visit(code.file(path).source);
  }
  if (helpers.size > 0) for (const path of files) {
    const { source } = code.file(path);
    const known = namesIn(source, helpers);
    if (known.size === 0) continue;
    const visit = (node: ts.Node, inside: boolean) => {
      const [name] = ts.isCallExpression(node) ? node.arguments : [];
      // Called inside a function, it may only matter for a feature that is off, so then it is asked about, not demanded.
      if (name && ts.isStringLiteralLike(name) && ts.isCallExpression(node) && ts.isIdentifier(node.expression) && known.has(node.expression.text)) add(name.text, !inside && node.arguments.length === 1 && !hasFallback(node), node, node.arguments[1] ? worksAnywhere(node.arguments[1]) : hasFallback(node));
      ts.forEachChild(node, (child) => visit(child, inside || ts.isFunctionLike(node)));
    };
    visit(source, false);
  }
  return [...settings.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The X in `function X(name) { ... process.env[name] ... throw }`, a common way to insist on a variable. */
function helperAround(node: ts.Node): string | undefined {
  if (!ts.isElementAccessExpression(node) || !isEnv(node.expression) || !ts.isIdentifier(node.argumentExpression)) return undefined;
  const variable = node.argumentExpression.text;
  let at: ts.Node | undefined = node.parent;
  while (at && !ts.isFunctionLike(at)) at = at.parent;
  const first = at?.parameters[0]?.name;
  if (!at || !first || !ts.isIdentifier(first) || first.text !== variable || !/\bthrow\b|process\.exit/.test(at.getText())) return undefined;
  if (ts.isFunctionDeclaration(at)) return at.name?.text;
  return ts.isVariableDeclaration(at.parent) && ts.isIdentifier(at.parent.name) ? at.parent.name.text : undefined;
}

/** Which of these names a file declares at its top level or imports, so that an unrelated function is not mistaken for one. */
function namesIn(source: ts.SourceFile, wanted: Set<string>): Set<string> {
  const found = new Set<string>();
  for (const item of source.statements) {
    if (ts.isFunctionDeclaration(item) && item.name) found.add(item.name.text);
    if (ts.isVariableStatement(item)) for (const { name } of item.declarationList.declarations) if (ts.isIdentifier(name)) found.add(name.text);
    if (ts.isImportDeclaration(item) && item.importClause?.namedBindings && ts.isNamedImports(item.importClause.namedBindings)) for (const { name, propertyName } of item.importClause.namedBindings.elements) if (!propertyName) found.add(name.text);
  }
  return new Set([...found].filter((name) => wanted.has(name)));
}

function readSchema(node: ts.ObjectLiteralExpression, add: (name: string, required: boolean, node: ts.Node, fallback: boolean) => void, nested = false): void {
  for (const item of node.properties) {
    if (!ts.isPropertyAssignment(item)) continue;
    const name = propertyName(item.name) ?? "";
    if (VARIABLE.test(name)) add(name, !/\.(default|optional|nullish|catch)\(|\b(default|devDefault)\s*:|\.partial\(/.test(item.initializer.getText()), item, /\.(default|catch)\(|\b(default|devDefault)\s*:/.test(item.initializer.getText()) && !LOCAL.test(item.initializer.getText()));
    else if (!nested && ts.isObjectLiteralExpression(item.initializer)) readSchema(item.initializer, add, true);
  }
}

const isEnv = (node: ts.Node): boolean => /^(process|Bun|import\.meta|globalThis\.process)\.env$/.test(node.getText());
const mentionsEnv = (node: ts.Node): boolean => isEnv(node) || (ts.isObjectLiteralExpression(node) && node.properties.some((item) => (ts.isPropertyAssignment(item) && isEnv(item.initializer)) || (ts.isSpreadAssignment(item) && isEnv(item.expression))));

/**
 * A value is required only if the code shows it: it throws or exits when the value is missing, or it is written as
 * `process.env.X!`. Passing a value along proves nothing, because the receiver may well accept undefined.
 */
function isRequired(node: ts.Expression): boolean {
  if (ts.isNonNullExpression(node.parent) || (ts.isAsExpression(node.parent) && node.parent.type.getText() === "string")) return true;
  if (stopsWithout(node)) return true;
  const { parent } = node;
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
    const { text } = parent.name;
    const block = parent.parent.parent.parent;
    let found = false;
    ts.forEachChild(block, (statement) => {
      if (ts.isIfStatement(statement)) ts.forEachChild(statement.expression, function visit(item) { if (ts.isIdentifier(item) && item.text === text && stopsWithout(item)) found = true; ts.forEachChild(item, visit); });
    });
    return found;
  }
  return false;
}

const LOCAL = /localhost|127\.0\.0\.1|0\.0\.0\.0/;
/** An empty value, another variable or an address on this machine does not stand in for the real thing once deployed. */
const worksAnywhere = (node: ts.Expression) => !/^(["'`]{2}|undefined|null)$|\benv\b/.test(node.getText()) && !LOCAL.test(node.getText());

/** `X ?? "info"`, and `X === "true"`, which is a switch that is off when it is missing. */
function hasFallback(node: ts.Node): boolean {
  let at = node;
  while (ts.isParenthesizedExpression(at.parent) || ts.isAsExpression(at.parent) || (ts.isCallExpression(at.parent) && /^(Number|parseInt|parseFloat|String)$/.test(at.parent.expression.getText()))) at = at.parent;
  const { parent } = at;
  if (!ts.isBinaryExpression(parent) || parent.left !== at) return ts.isBinaryExpression(parent) && isEquality(parent) && ts.isStringLiteralLike(parent.left);
  const { kind } = parent.operatorToken;
  if (kind === ts.SyntaxKind.QuestionQuestionToken || kind === ts.SyntaxKind.BarBarToken) return worksAnywhere(parent.right);
  return isEquality(parent) && ts.isStringLiteralLike(parent.right);
}
const isEquality = (node: ts.BinaryExpression) => /^[!=]==?$/.test(node.operatorToken.getText());

/** True for the X in `if (!X) throw` and `if (!X || !Y) process.exit(1)`. */
function stopsWithout(node: ts.Expression): boolean {
  if (!ts.isPrefixUnaryExpression(node.parent) || node.parent.operator !== ts.SyntaxKind.ExclamationToken) return false;
  let at: ts.Node = node.parent;
  while (ts.isParenthesizedExpression(at.parent) || (ts.isBinaryExpression(at.parent) && at.parent.operatorToken.kind === ts.SyntaxKind.BarBarToken)) at = at.parent;
  return ts.isIfStatement(at.parent) && at.parent.expression === at && /\bthrow\b|process\.exit/.test(at.parent.thenStatement.getText());
}
