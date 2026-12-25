import { ts } from "ts-morph";
import { enclosingClass, lastName, requiredModule, type CallLike, type Codebase, type FunctionNode } from "./codebase";

/** What a function's parameters and `this` stand for while its body is being read. */
export interface Scope {
  params?: Map<ts.ParameterDeclaration, () => Value[]>;
  self?: InstanceValue;
}

export interface CallInfo {
  node: CallLike;
  args: readonly ts.Expression[];
  scope: Scope;
}

/** Something that came out of a package we do not read, such as `new Pool(...)` or `express().listen`. */
export interface ExternalValue {
  kind: "external";
  pkg: string;
  /** Property names read from it, or from the result of `call` when there is one. */
  members: string[];
  /** What was called to produce it. */
  callee?: ExternalValue;
  call?: CallInfo;
}

interface InstanceValue {
  kind: "instance";
  owner: ts.ClassLikeDeclaration;
  args: readonly ts.Expression[];
  scope: Scope;
}

/** What an expression could turn out to be. Code with branches gives several. */
export type Value =
  /**
   * `holds` is set when the way the value is used says what is in it: "url" if it is taken apart as a URL, "part" if it
   * is one piece of a longer string, and "file" if it names a file to read.
   */
  | { kind: "env"; name: string; holds?: "url" | "part" | "file" }
  | { kind: "all-env" }
  | { kind: "literal"; text: string }
  | { kind: "object"; node: ts.ObjectLiteralExpression; scope: Scope }
  | { kind: "function"; node: FunctionNode; scope: Scope }
  | { kind: "class"; node: ts.ClassLikeDeclaration }
  | InstanceValue
  | ExternalValue
  | { kind: "global"; name: string }
  | { kind: "unknown"; reason: string };

const NO_SCOPE: Scope = {};
const NO_ARGS: readonly ts.Expression[] = [];
const MAX_DEPTH = 60;
const MAX_CALLERS = 25;
/** The most expressions read to answer one question, so that tangled code cannot hang a scan. */
const MAX_STEPS = 5_000;

/** Methods and functions whose result is still "the same setting", only tidied up. */
const PASS_THROUGH_METHODS = new Set(["trim", "toString", "replace", "replaceAll", "toLowerCase", "toUpperCase", "split", "slice", "substring", "concat", "valueOf", "at", "pop", "shift", "filter", "map", "join", "padStart", "trimEnd", "trimStart"]);
const PASS_THROUGH_GLOBALS = new Set(["Number", "String", "parseInt", "parseFloat", "Boolean", "encodeURIComponent", "decodeURIComponent", "encodeURI", "decodeURI", "URL", "Object.freeze", "Object.assign", "JSON.parse", "JSON.stringify", "Number.parseInt", "Number.parseFloat", "Array.from", "structuredClone"]);
/** Array methods that keep the same items. */
const SAME_ITEMS = new Set(["filter", "slice", "reverse", "sort", "flat", "concat"]);
/** Packages and functions that combine option objects, such as deepmerge, lodash.merge and defu. */
const MERGES = /merge|defaults|defu|extend|assign/i;
/** Effect wraps values. These functions put a value in or take it out without changing it. */
const EFFECT_SAME_VALUE = /^(succeed|orDie|run(Sync|Promise|Fork)(Exit)?)$/;
/** Where validators put the parsed values: `schema.safeParse(process.env).data`. */
const RESULT_WRAPPERS = new Set(["data", "value", "output", "right", "parsed"]);
const ENV_ARGUMENT_KEYS = ["runtimeEnv", "runtimeEnvStrict", "experimental__runtimeEnv", "processEnv"];

const unknown = (reason: string): Value[] => [{ kind: "unknown", reason }];

/**
 * Works out where a value comes from by reading the code, following variables, imports, functions and classes.
 * `path` names the properties read from the expression: tracing `config.db.url` evaluates `config` with ["db", "url"].
 */
export class Evaluator {
  private active = new Set<string>();
  private ids = new WeakMap<object, number>();
  private nextId = 0;
  private depth = 0;
  private cutShort = 0;
  private steps = 0;
  private scopes = new Map<string, Scope>();
  private instances = new Map<string, InstanceValue>();
  private cache = new Map<string, Value[]>();

  constructor(private code: Codebase) {}

  evaluate(node: ts.Node, path: string[] = [], scope: Scope = NO_SCOPE): Value[] {
    const key = `${this.id(node)}|${this.id(scope)}|${path.join(".")}`;
    const cached = this.cache.get(key);
    if (cached) return cached;
    // A value defined in terms of itself adds nothing new.
    if (this.active.has(key)) {
      this.cutShort++;
      return [];
    }
    if (this.depth === 0) this.steps = 0;
    if (this.depth >= MAX_DEPTH || ++this.steps > MAX_STEPS) {
      this.cutShort++;
      return unknown("too many steps to follow");
    }
    const cutShortBefore = this.cutShort;
    this.active.add(key);
    this.depth++;
    try {
      const result = this.distinct(this.read(node, path, scope));
      // A result that stopped early can be incomplete, so it is not reused.
      if (this.depth === 1 || this.cutShort === cutShortBefore) this.cache.set(key, result);
      return result;
    } finally {
      this.depth--;
      this.active.delete(key);
    }
  }

  private id(value: object): number {
    let id = this.ids.get(value);
    if (id === undefined) this.ids.set(value, (id = this.nextId++));
    return id;
  }

  /** Branches often lead to the same place. Dropping repeats keeps lists from doubling at every step. */
  private distinct(values: Value[]): Value[] {
    if (values.length < 2) return values;
    return [...new Map(values.map((value) => [this.describe(value), value])).values()];
  }

  private describe(value: Value): string {
    switch (value.kind) {
      case "env":
        return `env ${value.name} ${value.holds ?? ""}`;
      case "global":
        return `global ${value.name}`;
      case "literal":
        return `literal ${value.text}`;
      case "unknown":
        return `unknown ${value.reason}`;
      case "external":
        return `external ${value.pkg} ${value.members.join(".")} ${value.call ? `${this.id(value.call.node)} ${this.id(value.call.scope)}` : ""}`;
      case "object":
      case "function":
        return `${value.kind} ${this.id(value.node)} ${this.id(value.scope)}`;
      case "class":
        return `class ${this.id(value.node)}`;
      case "instance":
        return `instance ${this.id(value)}`;
      case "all-env":
        return "all-env";
    }
  }

  private read(node: ts.Node, path: string[], scope: Scope): Value[] {
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node) || ts.isAwaitExpression(node) || ts.isTypeAssertionExpression(node))
      return this.evaluate(node.expression, path, scope);
    if (ts.isYieldExpression(node)) return node.expression ? this.evaluate(node.expression, path, scope) : [];
    if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return [{ kind: "literal", text: node.text }];
    if (ts.isTemplateExpression(node)) {
      const parts = node.templateSpans.map((span) => this.evaluate(span.expression, [], scope));
      // `${prefix}_URL` with a known prefix is a known name.
      if (parts.every((part) => part.length === 1 && part[0]!.kind === "literal")) return [{ kind: "literal", text: node.head.text + node.templateSpans.map((span, i) => (parts[i]![0] as { text: string }).text + span.literal.text).join("") }];
      const isWhole = node.templateSpans.length === 1 && node.head.text === "" && node.templateSpans[0]!.literal.text === "";
      return isWhole ? parts.flat() : parts.flat().map((value) => (value.kind === "env" ? { ...value, holds: value.holds ?? "part" } : value));
    }
    if (ts.isPrefixUnaryExpression(node)) return node.operator === ts.SyntaxKind.PlusToken ? this.evaluate(node.operand, path, scope) : [];
    if (node.kind === ts.SyntaxKind.NullKeyword || node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return [];

    if (ts.isBinaryExpression(node)) {
      switch (node.operatorToken.kind) {
        case ts.SyntaxKind.BarBarToken:
        case ts.SyntaxKind.QuestionQuestionToken:
        case ts.SyntaxKind.PlusToken:
          return [...this.evaluate(node.left, path, scope), ...this.evaluate(node.right, path, scope)];
        case ts.SyntaxKind.AmpersandAmpersandToken:
        case ts.SyntaxKind.CommaToken:
        case ts.SyntaxKind.EqualsToken:
        case ts.SyntaxKind.QuestionQuestionEqualsToken:
        case ts.SyntaxKind.BarBarEqualsToken:
          return this.evaluate(node.right, path, scope);
        default:
          return [];
      }
    }
    if (ts.isConditionalExpression(node)) return [...this.evaluate(node.whenTrue, path, scope), ...this.evaluate(node.whenFalse, path, scope)];
    if (ts.isPropertyAccessExpression(node)) return isEnvObject(node) ? readEnv(path) : this.evaluate(node.expression, [node.name.text, ...path], scope);
    if (ts.isElementAccessExpression(node)) {
      const keys = this.evaluate(node.argumentExpression, [], scope);
      const names = keys.flatMap((value) => (value.kind === "literal" ? [value.text] : []));
      if (names.length > 0) return names.flatMap((name) => this.evaluate(node.expression, [name, ...path], scope));
      // urls[region] could be any of the values in the table.
      const options = this.evaluate(node.expression, [], scope).flatMap((value) =>
        value.kind === "object" ? value.node.properties.flatMap((item) => (item.name && propertyName(item.name) !== undefined ? this.evaluate(value.node, [propertyName(item.name)!, ...path], value.scope) : [])) : [],
      );
      return options.length > 0 ? options : unknown("the name is worked out while the app runs");
    }
    if (ts.isObjectLiteralExpression(node)) return path.length === 0 ? [{ kind: "object", node, scope }] : this.readObject(node, path, scope);
    if (ts.isArrayLiteralExpression(node)) {
      const [first, ...rest] = path;
      const index = first === undefined ? NaN : Number(first);
      if (Number.isInteger(index)) return node.elements[index] ? this.evaluate(node.elements[index], rest, scope) : [];
      return node.elements.flatMap((item) => this.evaluate(item, path, scope));
    }
    if (ts.isSpreadElement(node)) return this.evaluate(node.expression, path, scope);
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) return path.length === 0 ? [{ kind: "function", node, scope }] : [];
    if (ts.isClassLike(node)) return path.length === 0 ? [{ kind: "class", node }] : this.readMember(node, path, scope, true);
    if (node.kind === ts.SyntaxKind.ThisKeyword) {
      const owner = scope.self?.owner ?? enclosingClass(node);
      if (!owner) return unknown("`this` could not be followed");
      return path.length === 0 ? [scope.self ?? { kind: "instance", owner, args: [], scope }] : this.readMember(owner, path, scope, false);
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) return this.readCall(node, path, scope);
    if (ts.isIdentifier(node)) return this.readIdentifier(node, path, scope);
    if (ts.isExportSpecifier(node)) return this.readSpecifier(node, path, scope);
    if (ts.isMetaProperty(node)) return [];
    return unknown("this kind of expression is not followed");
  }

  private readObject(node: ts.ObjectLiteralExpression, path: string[], scope: Scope): Value[] {
    const [name, ...rest] = path as [string, ...string[]];
    const found: Value[] = [];
    // Later properties override earlier ones, so read from the end.
    for (const property of [...node.properties].reverse()) {
      if (ts.isSpreadAssignment(property)) {
        found.push(...this.evaluate(property.expression, path, scope));
        continue;
      }
      if (!property.name || !this.isNamed(property.name, name, scope)) continue;
      if (ts.isPropertyAssignment(property)) return [...found, ...this.evaluate(property.initializer, rest, scope)];
      if (ts.isShorthandPropertyAssignment(property)) return [...found, ...this.evaluate(property.name, rest, scope)];
      if (ts.isGetAccessor(property)) return [...found, ...this.returned(property, rest, scope)];
      if (ts.isMethodDeclaration(property)) return [...found, ...this.evaluate(property, rest, scope)];
    }
    return found;
  }

  /** Also true for `{ [KEY]: value }` when KEY is a constant with that name. */
  private isNamed(property: ts.PropertyName, name: string, scope: Scope): boolean {
    if (propertyName(property) === name) return true;
    return ts.isComputedPropertyName(property) && !ts.isStringLiteralLike(property.expression) && this.evaluate(property.expression, [], scope).some((value) => value.kind === "literal" && value.text === name);
  }

  /** Reads a property of a class: a field, a getter, a method, a constructor parameter or `this.x = ...`. */
  private readMember(owner: ts.ClassLikeDeclaration, path: string[], scope: Scope, isStatic: boolean): Value[] {
    const [name, ...rest] = path as [string, ...string[]];
    const found: Value[] = [];
    for (const member of owner.members) {
      if (ts.isConstructorDeclaration(member) && !isStatic) {
        const param = member.parameters.find((item) => ts.isIdentifier(item.name) && item.name.text === name && ts.getModifiers(item)?.length);
        if (param) found.push(...this.readParameter(param, rest, this.constructorScope(member, scope)));
        continue;
      }
      if (!member.name || propertyName(member.name) !== name) continue;
      if (ts.isPropertyDeclaration(member) && member.initializer) found.push(...this.evaluate(member.initializer, rest, scope));
      if (ts.isGetAccessor(member)) found.push(...this.returned(member, rest, scope));
      if (ts.isMethodDeclaration(member)) found.push(...this.evaluate(member, rest, scope));
    }
    for (const value of this.code.memberAssignments(owner, name)) {
      const holder = enclosingFunction(value);
      found.push(...this.evaluate(value, rest, holder && ts.isConstructorDeclaration(holder) ? this.constructorScope(holder, scope) : scope));
    }
    if (found.length > 0) return found;

    const parent = owner.heritageClauses?.find((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
    if (!parent) return [];
    return this.evaluate(parent.expression, [], scope).flatMap((value): Value[] => {
      if (value.kind === "class") return this.readMember(value.node, path, scope, isStatic);
      return value.kind === "external" ? [{ ...value, members: [...value.members, ...path] }] : [];
    });
  }

  /** What a class extends, when that comes from a package: `class Cache extends Redis`. */
  packageParent(owner: ts.ClassLikeDeclaration): ExternalValue | undefined {
    const parent = owner.heritageClauses?.find((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
    return parent && this.evaluate(parent.expression).find((value) => value.kind === "external");
  }

  private constructorScope(node: ts.ConstructorDeclaration, scope: Scope): Scope {
    return scope.self ? this.bind(node, scope.self.args, scope.self.scope, scope.self) : scope;
  }

  private readIdentifier(node: ts.Identifier, path: string[], scope: Scope): Value[] {
    if (node.text === "undefined") return [];
    const declarations = this.code.declarations(node);
    if (declarations.length === 0) {
      const names = node.text === "globalThis" || node.text === "global" ? path : [node.text, ...path];
      if (/^(process|Bun)$/.test(names[0] ?? "") && names[1] === "env") return readEnv(names.slice(2));
      return [{ kind: "global", name: names.join(".") }];
    }
    return declarations.flatMap((declaration) => this.readDeclaration(declaration, path, scope));
  }

  private readDeclaration(node: ts.Declaration, path: string[], scope: Scope): Value[] {
    if (ts.isImportSpecifier(node)) return this.readImport(node, (node.parent.parent.parent as ts.ImportDeclaration).moduleSpecifier, [(node.propertyName ?? node.name).text, ...path]);
    if (ts.isImportClause(node)) return this.readImport(node, (node.parent as ts.ImportDeclaration).moduleSpecifier, ["default", ...path]);
    if (ts.isNamespaceImport(node)) return this.readImport(node, (node.parent.parent as ts.ImportDeclaration).moduleSpecifier, path);
    if (ts.isImportEqualsDeclaration(node)) return ts.isExternalModuleReference(node.moduleReference) ? this.readImport(node, node.moduleReference.expression, path) : [];
    if (ts.isVariableDeclaration(node)) {
      const values = node.initializer ? [...this.evaluate(node.initializer, path, scope)] : [];
      if (!(ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const) && ts.isIdentifier(node.name)) {
        const symbol = this.code.symbol(node.name);
        if (symbol) for (const value of this.code.assignmentsTo(symbol, node.getSourceFile())) values.push(...this.evaluate(value, path, scope));
      }
      return values;
    }
    if (ts.isBindingElement(node)) return this.readBinding(node, path, scope);
    if (ts.isParameter(node)) return this.readParameter(node, path, scope);
    if (ts.isEnumDeclaration(node)) {
      const member = node.members.find((item) => propertyName(item.name) === path[0]);
      return member?.initializer ? this.evaluate(member.initializer, [], scope) : [];
    }
    if (ts.isFunctionDeclaration(node)) return node.body ? this.evaluate(node, path, NO_SCOPE) : [];
    if (ts.isClassLike(node)) return this.evaluate(node, path, NO_SCOPE);
    return [];
  }

  /** `const { DATABASE_URL: url = "x" } = source` reads DATABASE_URL from source. */
  private readBinding(node: ts.BindingElement, path: string[], scope: Scope): Value[] {
    let names = path;
    let at: ts.BindingElement = node;
    for (;;) {
      if (ts.isArrayBindingPattern(at.parent)) names = [String(at.parent.elements.indexOf(at)), ...names];
      else if (!at.dotDotDotToken) names = [propertyName(at.propertyName ?? (at.name as ts.Identifier)) ?? "", ...names];
      const holder = at.parent.parent;
      if (ts.isBindingElement(holder)) {
        at = holder;
        continue;
      }
      const fallback = node.initializer ? this.evaluate(node.initializer, path, scope) : [];
      if (ts.isParameter(holder)) return [...this.readParameter(holder, names, scope), ...fallback];
      return [...(holder.initializer ? this.evaluate(holder.initializer, names, scope) : []), ...fallback];
    }
  }

  private readParameter(node: ts.ParameterDeclaration, path: string[], scope: Scope): Value[] {
    const bound = scope.params?.get(node);
    const fallback = node.initializer ? this.evaluate(node.initializer, path, NO_SCOPE) : [];
    if (bound) {
      const values = bound();
      if (values.length > 0) return [...this.descend(values, path), ...fallback];
      // Nothing was passed, so if this is a class Nest builds, the parameter is filled in by its type.
      return fallback.length === 0 && ts.isConstructorDeclaration(node.parent) ? this.injected(node, path) : fallback;
    }
    // Reached from inside the function, so look at everyone who calls it.
    const values = this.callers(node.parent as FunctionNode).flatMap((call) => {
      const index = (node.parent as FunctionNode).parameters.indexOf(node);
      const arg = call.arguments?.[index];
      return arg ? this.evaluate(arg, path, NO_SCOPE) : [];
    });
    if (values.length > 0 || fallback.length > 0) return [...values, ...fallback];
    const injected = this.injected(node, path);
    if (injected.length > 0) return injected;
    // `create().then((app) => app.listen())`
    const outer = node.parent.parent;
    if (ts.isCallExpression(outer) && ts.isPropertyAccessExpression(outer.expression) && outer.expression.name.text === "then" && outer.arguments[0] === node.parent && (node.parent as FunctionNode).parameters[0] === node)
      return this.evaluate(outer.expression.expression, path, scope);
    return unknown(`"${node.name.getText()}" is passed in while the app runs`);
  }

  /**
   * Nest builds classes itself and fills in constructor parameters by their type, so no call to follow exists:
   * `constructor(private config: ConfigService)`. Factories get their parameters the same way.
   */
  private injected(node: ts.ParameterDeclaration, path: string[]): Value[] {
    if (!node.type || !ts.isTypeReferenceNode(node.type) || !ts.isIdentifier(node.type.typeName)) return [];
    // `@Inject(dbConfig.KEY) config: ConfigType<typeof dbConfig>`
    const [argument] = node.type.typeArguments ?? [];
    if (node.type.typeName.text === "ConfigType" && argument && ts.isTypeQueryNode(argument) && ts.isIdentifier(argument.exprName))
      return this.evaluate(argument.exprName).flatMap((value) => (value.kind === "external" ? this.namespaceOf(value, path) : []));
    return this.evaluate(node.type.typeName).flatMap((value): Value[] => {
      if (value.kind === "class") return this.descend([this.injectedInstance(value.node)], path);
      return value.kind === "external" && value.pkg === "@nestjs/config" ? [{ ...value, members: [...value.members, ...path] }] : [];
    });
  }

  private injectedInstance(owner: ts.ClassLikeDeclaration): InstanceValue {
    const key = `injected ${this.id(owner)}`;
    const instance: InstanceValue = this.instances.get(key) ?? { kind: "instance", owner, args: NO_ARGS, scope: NO_SCOPE };
    this.instances.set(key, instance);
    return instance;
  }

  /** What `registerAs("database", () => ({ ... }))` returns. */
  private namespaceOf(value: ExternalValue, path: string[]): Value[] {
    if (value.pkg !== "@nestjs/config" || value.callee?.members.at(-1) !== "registerAs" || !value.call?.args[1]) return [];
    return this.evaluate(value.call.args[1], [], value.call.scope).flatMap((fn) => (fn.kind === "function" ? this.returned(fn.node, path, fn.scope) : []));
  }

  /**
   * `config.get("database.host")`. The key is looked up in the app's config files first, because that is where it is
   * matched to a variable. A plain name such as "DATABASE_URL" is the variable itself.
   */
  private readConfigKey(args: readonly ts.Expression[], path: string[], scope: Scope): Value[] {
    if (!args[0]) return [];
    const fallback = args[1] ? this.evaluate(args[1], path, scope).filter((value) => value.kind !== "object") : [];
    return this.evaluate(args[0], [], scope).flatMap((value): Value[] => {
      if (value.kind !== "literal") return unknown("the name of the setting is worked out while the app runs");
      const keys = [...value.text.split("."), ...path];
      const found = [
        ...this.code.callsNamed("registerAs").flatMap((call) => {
          const [name] = call.arguments ?? [];
          if (!name || !this.evaluate(name).some((item) => item.kind === "literal" && item.text === keys[0])) return [];
          return this.evaluate(call).flatMap((item) => (item.kind === "external" ? this.namespaceOf(item, keys.slice(1)) : []));
        }),
        ...this.code.callsNamed("forRoot").flatMap((call) => {
          const [options] = call.arguments ?? [];
          if (!options || !this.evaluate(call.expression).some((item) => item.kind === "external" && item.pkg === "@nestjs/config")) return [];
          const loaded = this.evaluate(options, ["load"]).flatMap((item) => (item.kind === "function" ? this.returned(item.node, keys, item.scope) : []));
          const validated = this.evaluate(options, ["validate"]).flatMap((item) => {
            const param = item.kind === "function" ? item.node.parameters[0] : undefined;
            return item.kind === "function" && param ? this.returned(item.node, keys, { params: new Map([[param, () => [{ kind: "all-env" }] as Value[]]]) }) : [];
          });
          return [...loaded, ...validated];
        }),
      ].filter((item) => item.kind !== "unknown");
      if (found.length > 0) return [...found, ...fallback];
      if (/^[A-Za-z_]\w*$/.test(value.text) && path.length === 0) return [{ kind: "env", name: value.text }, ...fallback];
      return [...unknown(`the setting "${value.text}" was not found in a config file`), ...fallback];
    });
  }

  /** The options an async Nest module ends up with, from `useFactory`, or from `useClass` and its `method`. */
  moduleOptions(given: Value[], method: string): Value[] {
    return given.flatMap((value) => {
      if (value.kind !== "object") return [];
      const factories = this.evaluate(value.node, ["useFactory"], value.scope);
      const classes = ["useClass", "useExisting"].flatMap((key) => this.evaluate(value.node, [key], value.scope));
      return [
        ...factories.flatMap((item) => (item.kind === "function" ? this.returned(item.node, [], item.scope) : [])),
        ...classes.flatMap((item) => {
          if (item.kind !== "class") return [];
          const self = this.injectedInstance(item.node);
          return this.readMember(item.node, [method], this.selfScope(self), false).flatMap((fn) => (fn.kind === "function" ? this.returned(fn.node, [], this.selfScope(self)) : []));
        }),
      ];
    });
  }

  /** The module that the class or function in a call was imported from, as it was written. */
  importsOf(node: ts.Node): string[] {
    return this.code.file(node.getSourceFile().fileName).imports;
  }

  /**
   * The ways a piece of code is reached, one scope per caller. `connect(a); connect(b)` makes two clients from the one
   * `new Redis(url)` inside `connect`, and they may be for different servers.
   */
  scopesAround(node: ts.Node): { scope: Scope; used: boolean }[] {
    for (let at = enclosingFunction(node); at; at = enclosingFunction(at)) {
      const fn = at;
      if (fn.parameters.length === 0) continue;
      const calls = this.callers(fn);
      if (calls.length > 0) return calls.map((call) => ({ scope: this.bind(fn, call.arguments ?? NO_ARGS, NO_SCOPE), used: this.seemsUsed(call) }));
    }
    return [{ scope: NO_SCOPE, used: true }];
  }

  /** False when a call sits in a function that takes arguments and that nothing calls, such as a spare exported helper. */
  private seemsUsed(node: ts.Node): boolean {
    const fn = enclosingFunction(node);
    return !fn || !ts.isFunctionDeclaration(fn) || fn.parameters.length === 0 || this.callers(fn).length > 0;
  }

  private callers(fn: FunctionNode): CallLike[] {
    const named = fn.parent;
    const name = ts.isConstructorDeclaration(fn) ? (fn.parent as ts.ClassLikeDeclaration).name?.text : fn.name && ts.isIdentifier(fn.name) ? fn.name.text : ts.isVariableDeclaration(named) && ts.isIdentifier(named.name) ? named.name.text : ts.isPropertyAssignment(named) ? propertyName(named.name) : undefined;
    if (!name) return [];
    return this.code.callsNamed(name).slice(0, MAX_CALLERS).filter((call) =>
      this.evaluate(call.expression, []).some((value) => (value.kind === "function" && value.node === fn) || (value.kind === "class" && value.node === fn.parent)),
    );
  }

  /** Continues reading `path` from values that have already been worked out. */
  private descend(values: Value[], path: string[]): Value[] {
    if (path.length === 0) return values;
    return values.flatMap((value): Value[] => {
      switch (value.kind) {
        case "all-env":
          return readEnv(path);
        case "object":
          return this.evaluate(value.node, path, value.scope);
        case "class":
          return this.readMember(value.node, path, NO_SCOPE, true);
        case "instance":
          return this.readMember(value.owner, path, this.selfScope(value), false);
        case "external":
          return [{ ...value, members: [...value.members, ...path] }];
        case "global":
          return [{ kind: "global", name: [value.name, ...path].join(".") }];
        case "env":
          return [value];
        default:
          return value.kind === "unknown" ? [value] : [];
      }
    });
  }

  private readImport(node: ts.Node, specifier: ts.Expression, path: string[]): Value[] {
    if (!ts.isStringLiteralLike(specifier)) return unknown("the imported file is worked out while the app runs");
    const target = this.code.resolveImport(specifier.text, node);
    if ("file" in target) return this.readExport(target.file, path);
    if ("missing" in target) return unknown(`${specifier.text} was not found`);
    if (["process", "bun"].includes(target.external)) return this.readGlobalModule(target.external, path);
    return [{ kind: "external", pkg: subpath(specifier.text, target.external), members: withoutDefault(path) }];
  }

  /** `import { env } from "process"` and `import { env } from "bun"`. */
  private readGlobalModule(name: string, path: string[]): Value[] {
    const members = withoutDefault(path);
    if (members[0] === "env") return readEnv(members.slice(1));
    return [{ kind: "global", name: [name === "bun" ? "Bun" : name, ...members].join(".") }];
  }

  /** Reads a value exported by a file. An empty path means the whole module. */
  readExport(file: string, path: string[], seen = new Set<string>()): Value[] {
    const [name, ...rest] = path;
    if (seen.has(`${file}|${name}`)) return [];
    seen.add(`${file}|${name}`);
    const info = this.code.file(file);
    const whole = info.exports.get("=");
    if (name === undefined) return whole && "node" in whole ? this.evaluate(whole.node, []) : [];
    const item = info.exports.get(name);
    if (item) {
      if ("node" in item) return this.evaluate(item.node, rest);
      return this.readReexport(item.from, info.source, item.name === "*" ? rest : [item.name, ...rest], seen);
    }
    if (whole && "node" in whole) return this.evaluate(whole.node, name === "default" ? rest : path);
    return info.stars.flatMap((from) => this.readReexport(from, info.source, path, seen, true));
  }

  private readReexport(from: string, source: ts.SourceFile, path: string[], seen: Set<string>, star = false): Value[] {
    const target = this.code.resolveImport(from, source);
    if ("file" in target) return this.readExport(target.file, path, seen);
    if ("missing" in target) return star ? [] : unknown(`${from} was not found`);
    return [{ kind: "external", pkg: subpath(from, target.external), members: withoutDefault(path) }];
  }

  private readSpecifier(node: ts.ExportSpecifier, path: string[], scope: Scope): Value[] {
    const name = (node.propertyName ?? node.name).text;
    // `export { x }`: find x among the file's own statements.
    for (const statement of node.getSourceFile().statements) {
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          const id = findBound(declaration.name, name);
          if (id) return this.evaluate(id, path, scope);
        }
      } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name?.text === name) {
        return this.evaluate(statement, path, scope);
      } else if (ts.isImportDeclaration(statement) && statement.importClause) {
        const { name: byDefault, namedBindings } = statement.importClause;
        const ids = [byDefault, ...(namedBindings ? (ts.isNamespaceImport(namedBindings) ? [namedBindings.name] : namedBindings.elements.map((item) => item.name)) : [])];
        const id = ids.find((item) => item?.text === name);
        if (id) return this.evaluate(id, path, scope);
      }
    }
    return [];
  }

  private readCall(node: CallLike, path: string[], scope: Scope): Value[] {
    const required = requiredModule(node);
    if (required !== undefined) return this.readImport(node, (node as ts.CallExpression).arguments[0]!, path);
    const args = node.arguments ?? NO_ARGS;

    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && PASS_THROUGH_METHODS.has(node.expression.name.text)) {
      const values = this.evaluate(node.expression.expression, [], scope);
      if (values.length > 0 && values.every((value) => value.kind === "env" || value.kind === "literal")) return values;
    }

    if (ts.isPropertyAccessExpression(node.expression) && SAME_ITEMS.has(node.expression.name.text)) return this.evaluate(node.expression.expression, path, scope);

    const callees = this.evaluate(node.expression, [], scope);
    const results: Value[] = [];
    let fromPackage = callees.length === 0;
    for (const callee of callees) {
      if (callee.kind === "function") {
        const self = this.receiver(node, scope);
        results.push(...this.returned(callee.node, path, this.bind(callee.node, args, scope, self ?? callee.scope.self, callee.scope.params)));
      } else if (callee.kind === "class") {
        const key = `${this.id(node)}|${this.id(scope)}|${this.id(callee.node)}`;
        const instance: InstanceValue = this.instances.get(key) ?? { kind: "instance", owner: callee.node, args, scope };
        this.instances.set(key, instance);
        results.push(...(path.length === 0 ? [instance] : this.readMember(callee.node, path, this.selfScope(instance), false)));
      } else if (callee.kind === "global" && PASS_THROUGH_GLOBALS.has(callee.name)) {
        const values = args.flatMap((arg) => this.evaluate(arg, callee.name.startsWith("Object.") ? path : [], scope));
        results.push(...(callee.name === "URL" ? values.map((value): Value => (value.kind === "env" ? { ...value, holds: "url" } : value)) : values));
      } else if (callee.kind === "env") {
        // A method of the setting itself, such as env.get("X").required() or process.env.X.normalize()
        results.push(callee);
      } else fromPackage = true;
    }
    if (!fromPackage) return results;

    const settings = callees.flatMap((callee) => (callee.kind === "external" && isConfigRead(callee) ? [this.readConfigKey(args, path, scope)] : []));
    if (settings.length > 0) return [...results, ...settings.flat()];
    // `app.get(ConfigService)` hands back the one instance Nest made.
    if (callees.some((callee) => callee.kind === "external" && ["get", "resolve"].includes(callee.members.at(-1) ?? "") && rootOf(callee).pkg === "@nestjs/core") && args[0]) {
      const found = this.evaluate(args[0], [], scope).flatMap((value): Value[] => (value.kind === "class" ? this.descend([this.injectedInstance(value.node)], path) : value.kind === "external" ? [{ ...value, members: [...value.members, ...path] }] : []));
      if (found.length > 0) return [...results, ...found];
    }

    // A package was handed the environment, so its result holds the same names: schema.parse(process.env).DATABASE_URL
    const validated = this.readValidated(node, args, callees, path, scope);
    if (validated) return [...results, ...validated];

    for (const callee of callees) {
      if (callee.kind === "external" && callee.pkg === "effect" && !callee.call && args[0]) {
        const name = callee.members.at(-1) ?? "";
        if (EFFECT_SAME_VALUE.test(name)) {
          results.push(...this.evaluate(args[0], path, scope));
          continue;
        }
        if (name === "gen") {
          for (const value of args.flatMap((arg) => this.evaluate(arg, [], scope))) if (value.kind === "function") results.push(...this.returned(value.node, path, value.scope));
          continue;
        }
      }
      if (callee.kind === "external" && !callee.call && (MERGES.test(callee.pkg) || MERGES.test(callee.members.at(-1) ?? ""))) results.push(...args.flatMap((arg) => this.evaluate(arg, path, scope)));
      else if (callee.kind === "external") results.push({ kind: "external", pkg: callee.pkg, callee, call: { node, args, scope }, members: path });
      else if (callee.kind === "global") results.push({ kind: "external", pkg: `global:${callee.name}`, callee: { kind: "external", pkg: `global:${callee.name}`, members: [] }, call: { node, args, scope }, members: path });
      else if (callee.kind === "unknown") results.push(callee);
    }
    return results.length > 0 ? results : unknown(`the result of ${node.expression.getText().slice(0, 40)}(...) could not be followed`);
  }

  private readValidated(node: CallLike, args: readonly ts.Expression[], callees: Value[], path: string[], scope: Scope): Value[] | undefined {
    const method = lastName(node.expression);
    const callee = callees.find((value) => value.kind === "external");
    // env-var: env.get("DATABASE_URL").required().asString()
    const root = callee && rootOf(callee);
    if (root?.pkg === "env-var") {
      const name = callsIn(callee!).concat({ node, args, scope }).find((call) => lastName(call.node.expression) === "get")?.args[0];
      return name ? this.evaluate(name, [], scope).flatMap((value): Value[] => (value.kind === "literal" ? [{ kind: "env", name: value.text }] : [])) : undefined;
    }
    if (root?.pkg === "dotenv") return path[0] === "parsed" ? readEnv(path.slice(1)) : undefined;

    let inner = path;
    while (inner.length > 0 && RESULT_WRAPPERS.has(inner[0]!)) inner = inner.slice(1);
    for (const arg of args) {
      const values = this.evaluate(arg, [], scope);
      const passesEnv = values.some((value) => value.kind === "all-env");
      const isParse = method !== undefined && /^(safe)?(parse|validate|decode|assert|check|cast)(Sync|Async|Unknown)*$/i.test(method);
      if (passesEnv || (isParse && values.some((value) => value.kind === "object"))) {
        const reshaped = this.readTransform(callee, values, inner);
        if (reshaped) return reshaped;
        return passesEnv ? readEnv(inner) : inner.length === 0 ? values : this.evaluate(arg, inner, scope);
      }
      // createEnv({ server: {...}, runtimeEnv: process.env })
      for (const key of ENV_ARGUMENT_KEYS) {
        if (!values.some((value) => value.kind === "object" && value.node.properties.some((item) => item.name && propertyName(item.name) === key))) continue;
        const found = this.evaluate(arg, [key, ...inner], scope);
        if (found.length > 0) return found;
      }
    }
    return undefined;
  }

  /** `schema.transform((env) => ({ databaseUrl: env.DATABASE_URL })).parse(process.env)` renames the variables. */
  private readTransform(callee: ExternalValue | undefined, input: Value[], path: string[]): Value[] | undefined {
    const fn = callee?.callee?.members.at(-1) === "transform" ? callee.call?.args[0] : undefined;
    if (!fn || path.length === 0) return undefined;
    for (const value of this.evaluate(fn, [], callee!.call!.scope)) {
      const [param] = value.kind === "function" ? value.node.parameters : [];
      if (value.kind === "function" && param) return this.returned(value.node, path, { params: new Map([[param, () => input]]) });
    }
    return undefined;
  }

  private receiver(node: CallLike, scope: Scope): InstanceValue | undefined {
    if (!ts.isPropertyAccessExpression(node.expression)) return undefined;
    return this.evaluate(node.expression.expression, [], scope).find((value) => value.kind === "instance");
  }

  private selfScope(self: InstanceValue): Scope {
    const key = `self ${this.id(self)}`;
    const scope = this.scopes.get(key) ?? { self };
    this.scopes.set(key, scope);
    return scope;
  }

  /** The same call read from the same place gives the same scope, which lets results be reused. */
  private bind(fn: FunctionNode, args: readonly ts.Expression[], scope: Scope, self?: InstanceValue, outer?: Scope["params"]): Scope {
    const key = [fn, args, scope, self ?? NO_SCOPE, outer ?? NO_SCOPE].map((item) => this.id(item)).join("|");
    const known = this.scopes.get(key);
    if (known) return known;
    const params = new Map(outer);
    fn.parameters.forEach((param, index) => {
      const given = param.dotDotDotToken ? args.slice(index) : args[index] ? [args[index]] : [];
      params.set(param, () => given.flatMap((arg) => this.evaluate(arg, [], scope)));
    });
    const bound = { params, self };
    this.scopes.set(key, bound);
    return bound;
  }

  /** Everything a function can return. */
  private returned(fn: FunctionNode, path: string[], scope: Scope): Value[] {
    if (!fn.body) return [];
    if (!ts.isBlock(fn.body)) return this.evaluate(fn.body, path, scope);
    const found: Value[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
      if (ts.isReturnStatement(node) && node.expression) found.push(...this.evaluate(node.expression, path, scope));
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(fn.body, visit);
    return found;
  }
}

/** The package import a value started from: `express()` for `express().use(x).listen`. */
export function rootOf(value: ExternalValue): ExternalValue {
  return value.callee ? rootOf(value.callee) : value;
}

/** `config.get("X")` on Nest's ConfigService, whether it was injected or made with `new`. */
function isConfigRead(callee: ExternalValue): boolean {
  if (!["get", "getOrThrow"].includes(callee.members.at(-1) ?? "")) return false;
  const root = rootOf(callee);
  return root.pkg === "@nestjs/config" && root.members[0] === "ConfigService";
}

/** Every call made to produce a value, first to last. */
export function callsIn(value: ExternalValue): CallInfo[] {
  return [...(value.callee ? callsIn(value.callee) : []), ...(value.call ? [value.call] : [])];
}

function readEnv(path: string[]): Value[] {
  return path[0] === undefined ? [{ kind: "all-env" }] : [{ kind: "env", name: path[0] }];
}

function isEnvObject(node: ts.PropertyAccessExpression): boolean {
  if (node.name.text !== "env") return false;
  const owner = node.expression;
  if (ts.isMetaProperty(owner)) return true;
  if (ts.isIdentifier(owner)) return owner.text === "process" || owner.text === "Bun";
  return ts.isPropertyAccessExpression(owner) && owner.name.text === "process" && owner.expression.getText() === "globalThis";
}

export function propertyName(name: ts.PropertyName | ts.BindingName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) || ts.isPrivateIdentifier(name)) return name.text;
  return ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression) ? name.expression.text : undefined;
}

function enclosingFunction(node: ts.Node): FunctionNode | undefined {
  for (let at = node.parent; at; at = at.parent) if (ts.isFunctionLike(at)) return at as FunctionNode;
  return undefined;
}

function findBound(name: ts.BindingName, wanted: string): ts.Identifier | undefined {
  if (ts.isIdentifier(name)) return name.text === wanted ? name : undefined;
  for (const item of name.elements) {
    const found = ts.isOmittedExpression(item) ? undefined : findBound(item.name, wanted);
    if (found) return found;
  }
  return undefined;
}

/** `default` is only an artefact of how CommonJS packages are imported: `redis.default.createClient` is `createClient`. */
function withoutDefault(path: string[]): string[] {
  return path.filter((name) => name !== "default");
}

/** Keeps the part of "drizzle-orm/node-postgres" that says which database it is for. */
function subpath(specifier: string, pkg: string): string {
  return specifier.replace(/^node:/, "").startsWith(pkg) ? specifier.replace(/^node:/, "") : pkg;
}
