import { relative } from "node:path";
import { Project, ts } from "ts-morph";
import type { Package } from "./files";
import { findPrismaSchemas, type PrismaSchema } from "./prisma";
import { Resolver, type Resolution } from "./resolver";
import type { Site } from "./types";

export type CallLike = ts.CallExpression | ts.NewExpression;
export type FunctionNode = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration | ts.ConstructorDeclaration | ts.GetAccessorDeclaration;

/** One way a module makes a name available. */
export type Export = { node: ts.Node } | { from: string; name: string };

interface FileInfo {
  source: ts.SourceFile;
  imports: string[];
  exports: Map<string, Export>;
  stars: string[];
  /** Built output that was committed. It belongs to a library, so it says nothing about this app. */
  minified: boolean;
  /** Loads another module by a name worked out while the app runs, so what it loads is not known. */
  loadsByName: boolean;
  /** Has a class that Nest runs for each job or message in a queue. */
  consumesQueue: boolean;
}

/** The source files an app loads, parsed, with lookups by symbol. Nothing here runs the code. */
export class Codebase {
  readonly resolver: Resolver;
  readonly missing = new Set<string>();
  private files = new Map<string, FileInfo>();
  private project = new Project({
    skipAddingFilesFromTsConfig: true,
    skipFileDependencyResolution: true,
    skipLoadingLibFiles: true,
    compilerOptions: { allowJs: true, noResolve: true, noLib: true, types: [], jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  });
  private checkerCache?: ts.TypeChecker;
  private callIndex?: Map<string, CallLike[]>;
  private assignmentCache = new Map<ts.SourceFile, { symbol: ts.Symbol | undefined; property?: string; value: ts.Expression }[]>();

  private schemas: PrismaSchema[];

  constructor(readonly root: string, packages: Package[]) {
    this.schemas = findPrismaSchemas(root, packages);
    this.resolver = new Resolver(root, packages, this.schemas.flatMap((schema) => schema.outputs));
  }

  /** The schema behind a Prisma client: the one that generates what was imported, or else the closest one. */
  prismaSchemaFor(file: string, imports: string[]): PrismaSchema | undefined {
    const generated = this.schemas.find((schema) => imports.some((specifier) => {
      const path = this.resolver.pathOf(specifier, file);
      return path !== undefined && schema.outputs.some((output) => path === output || path.startsWith(`${output}/`));
    }));
    if (generated) return generated;
    const above = this.schemas.filter((schema) => file.startsWith(`${schema.dir}/`)).sort((a, b) => b.dir.length - a.dir.length)[0];
    return above ?? (this.schemas.length === 1 ? this.schemas[0] : undefined);
  }

  /** Loads a file and everything it imports, and returns the paths of all of them. */
  load(entry: string): Set<string> {
    const reached = new Set<string>();
    const queue = [entry];
    while (queue.length > 0) {
      const path = queue.pop()!;
      if (reached.has(path)) continue;
      reached.add(path);
      for (const specifier of this.file(path).imports) {
        const target = this.resolver.resolve(specifier, path);
        if ("file" in target) queue.push(target.file);
        else if ("missing" in target && !/\.(json|css|scss|svg|png|sql|md|txt|html|graphql|node|wasm)$/.test(specifier)) this.missing.add(`${relative(this.root, path)} imports ${specifier}, which was not found`);
      }
    }
    return reached;
  }

  file(path: string): FileInfo {
    let info = this.files.get(path);
    if (!info) {
      const source = this.project.addSourceFileAtPath(path).compilerNode;
      info = readFile(source);
      this.files.set(path, info);
      this.checkerCache = undefined;
      this.callIndex = undefined;
    }
    return info;
  }

  get paths(): string[] {
    return [...this.files.keys()];
  }

  resolveImport(specifier: string, from: ts.Node): Resolution {
    return this.resolver.resolve(specifier, from.getSourceFile().fileName);
  }

  private get checker(): ts.TypeChecker {
    return (this.checkerCache ??= this.project.getTypeChecker().compilerObject);
  }

  /** Declarations of the variable, parameter, import, function or class an identifier refers to. */
  declarations(id: ts.Identifier): ts.Declaration[] {
    return this.symbol(id)?.declarations ?? [];
  }

  symbol(id: ts.Identifier): ts.Symbol | undefined {
    if (id.parent && ts.isShorthandPropertyAssignment(id.parent)) return this.checker.getShorthandAssignmentValueSymbol(id.parent);
    return this.checker.getSymbolAtLocation(id);
  }

  /** Values given to a variable after it was declared: `let db; db = new Pool()`. */
  assignmentsTo(symbol: ts.Symbol, source: ts.SourceFile): ts.Expression[] {
    return this.assignments(source).filter((item) => item.symbol === symbol && !item.property).map((item) => item.value);
  }

  /** Values given to `this.name` or `Owner.name` inside a class. */
  memberAssignments(owner: ts.ClassLikeDeclaration, name: string): ts.Expression[] {
    const own = owner.name && this.symbol(owner.name as ts.Identifier);
    return this.assignments(owner.getSourceFile())
      .filter((item) => item.property === name && (item.symbol ? item.symbol === own : enclosingClass(item.value) === owner))
      .map((item) => item.value);
  }

  private assignments(source: ts.SourceFile) {
    let found = this.assignmentCache.get(source);
    if (!found) {
      found = [];
      const visit = (node: ts.Node) => {
        if (ts.isBinaryExpression(node) && [ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken].includes(node.operatorToken.kind)) {
          const { left, right } = node;
          if (ts.isIdentifier(left)) found!.push({ symbol: this.symbol(left), value: right });
          else if (ts.isPropertyAccessExpression(left)) {
            if (left.expression.kind === ts.SyntaxKind.ThisKeyword) found!.push({ symbol: undefined, property: left.name.text, value: right });
            else if (ts.isIdentifier(left.expression)) found!.push({ symbol: this.symbol(left.expression), property: left.name.text, value: right });
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      this.assignmentCache.set(source, found);
    }
    return found;
  }

  /** Calls anywhere in the loaded files whose last name is `name`, such as `createStore(...)` or `lib.createStore(...)`. */
  callsNamed(name: string): CallLike[] {
    if (!this.callIndex) {
      this.callIndex = new Map();
      for (const { source } of this.files.values())
        forEachCall(source, (call) => {
          const key = lastName(call.expression);
          if (!key) return;
          const list = this.callIndex!.get(key);
          if (list) list.push(call);
          else this.callIndex!.set(key, [call]);
        });
    }
    return this.callIndex.get(name) ?? [];
  }

  site(node: ts.Node, via: string): Site {
    const source = node.getSourceFile();
    return { file: relative(this.root, source.fileName), line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, via };
  }
}

export function forEachCall(root: ts.Node, visitCall: (call: CallLike) => void): void {
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) visitCall(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
}

export function lastName(node: ts.Expression): string | undefined {
  if (ts.isIdentifier(node)) return node.text;
  return ts.isPropertyAccessExpression(node) ? node.name.text : undefined;
}

export function enclosingClass(node: ts.Node): ts.ClassLikeDeclaration | undefined {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) if (ts.isClassLike(at)) return at;
  return undefined;
}

function isModuleLoad(node: ts.CallExpression): boolean {
  return node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require");
}

/** The specifier in `require("x")` or `import("x")`. */
export function requiredModule(node: ts.Node): string | undefined {
  if (!ts.isCallExpression(node)) return undefined;
  if (!isModuleLoad(node)) return undefined;
  const [arg] = node.arguments;
  return arg && ts.isStringLiteralLike(arg) ? arg.text : undefined;
}

function readFile(source: ts.SourceFile): FileInfo {
  const info: FileInfo = { source, imports: [], exports: new Map(), stars: [], minified: source.text.length > 5_000 && source.text.length / source.getLineStarts().length > 500, loadsByName: false, consumesQueue: false };
  const hasModifier = (node: ts.Node, kind: ts.SyntaxKind) => ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === kind);

  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      if (!isTypeOnlyImport(statement)) info.imports.push(statement.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
      const from = statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : undefined;
      if (from) info.imports.push(from);
      const clause = statement.exportClause;
      if (!clause && from) info.stars.push(from);
      else if (clause && ts.isNamespaceExport(clause) && from) info.exports.set(clause.name.text, { from, name: "*" });
      else if (clause && ts.isNamedExports(clause))
        for (const item of clause.elements) {
          const local = item.propertyName ?? item.name;
          info.exports.set(item.name.text, from ? { from, name: local.text } : { node: item });
        }
    } else if (ts.isExportAssignment(statement)) {
      info.exports.set(statement.isExportEquals ? "=" : "default", { node: statement.expression });
    } else if (hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
      if (ts.isVariableStatement(statement))
        for (const declaration of statement.declarationList.declarations) for (const name of boundNames(declaration.name)) info.exports.set(name.text, { node: name });
      else if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
        if (hasModifier(statement, ts.SyntaxKind.DefaultKeyword)) info.exports.set("default", { node: statement });
        else if (statement.name) info.exports.set(statement.name.text, { node: statement });
      }
    }
  }

  const visit = (node: ts.Node) => {
    const required = requiredModule(node);
    if (required) info.imports.push(required);
    else if (ts.isCallExpression(node) && isModuleLoad(node)) info.loadsByName = true;
    if (ts.isClassDeclaration(node) && ts.getDecorators(node)?.some((item) => ts.isCallExpression(item.expression) && lastName(item.expression.expression) === "Processor")) info.consumesQueue = true;
    const started = startedFile(node);
    if (started) info.imports.push(started);
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteral(node.moduleReference.expression)) info.imports.push(node.moduleReference.expression.text);
    // module.exports = x, module.exports.name = x, exports.name = x
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left)) {
      const target = node.left.getText(source);
      const named = /^(?:module\.)?exports\.(\w+)$/.exec(target)?.[1];
      if (target === "module.exports") info.exports.set("=", { node: node.right });
      else if (named) info.exports.set(named, { node: node.right });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return info;
}

/** A file run in a thread or child process: `new Worker(new URL("./job.js", import.meta.url))`, `fork("./job.js")`. */
function startedFile(node: ts.Node): string | undefined {
  if (!ts.isNewExpression(node) && !ts.isCallExpression(node)) return undefined;
  if (lastName(node.expression) !== (ts.isNewExpression(node) ? "Worker" : "fork")) return undefined;
  let [target] = node.arguments ?? [];
  if (target && ts.isNewExpression(target) && lastName(target.expression) === "URL") target = target.arguments?.[0];
  else if (target && ts.isCallExpression(target) && ["join", "resolve"].includes(lastName(target.expression) ?? "") && target.arguments[0]?.getText() === "__dirname") target = target.arguments[1];
  if (!target || !ts.isStringLiteralLike(target) || !/^[\w./-]+\.[cm]?[jt]s$/.test(target.text)) return undefined;
  return target.text.startsWith(".") ? target.text : `./${target.text}`;
}

function isTypeOnlyImport(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  const named = clause.namedBindings;
  return !clause.name && !!named && ts.isNamedImports(named) && named.elements.length > 0 && named.elements.every((item) => item.isTypeOnly);
}

function boundNames(name: ts.BindingName): ts.Identifier[] {
  if (ts.isIdentifier(name)) return [name];
  return name.elements.flatMap((item) => (ts.isOmittedExpression(item) ? [] : boundNames(item.name)));
}
