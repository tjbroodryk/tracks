import { existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { ts } from "ts-morph";
import { detectors } from "./detectors";
import { isBucket, plugins } from "./plugins";
import type { PackageCall } from "./detectors/types";
import { frameworkOf } from "./detectors/web";
import { bucketPartFromName, type Part } from "./scanner/connection";
import { Codebase, enclosingClass, forEachCall, lastName, type CallLike } from "./scanner/codebase";
import { findEntries, type Entry } from "./scanner/entries";
import { Evaluator, rootOf, type Value } from "./scanner/evaluate";
import { findSettings } from "./scanner/settings";
import { filesOfApp, isFrameworkConfig, unsupportedApps } from "./scanner/frameworks";
import { findPackages } from "./scanner/files";
import type { ResourceFinding, ResourceType, ScanResult, ServiceFinding, Site } from "./scanner/types";

/** One client in the code, before clients that share a database are put together. */
interface Client {
  type: ResourceType;
  envs: Set<string>;
  parts: Map<string, Part>;
  unresolved: Set<string>;
  /** Set when this client is one branch of a choice, so only one of the branches is ever made. */
  choice?: ts.Node;
  question?: string;
  caller: number;
  file: string;
  site: Site;
}

/** Reads an app and reports the services and databases it needs. The app is never run. */
export function scan(folder: string, addedEntries: string[] = []): ScanResult {
  const root = resolve(folder);
  const packages = findPackages(root);
  // Entries found only by a usual file name are guesses, so they give way once the user has named one.
  const entries = findEntries(root, packages).filter((entry) => addedEntries.length === 0 || entry.from !== "conventional name");
  // Entry files the user added by hand are read too, so that their databases are found.
  for (const added of addedEntries.map((path) => resolve(root, path)))
    if (existsSync(added) && !entries.some((entry) => entry.file === added)) {
      const pkg = packages.filter((item) => added.startsWith(`${item.dir}/`)).sort((a, b) => b.dir.length - a.dir.length)[0];
      if (pkg) entries.push({ file: added, pkg, from: "added by hand" });
    }
  const code = new Codebase(root, packages);
  const reached = new Map(entries.map((entry) => [entry, new Set((isFrameworkConfig(entry.file) ? [entry.file, ...filesOfApp(dirname(entry.file))] : [entry.file]).flatMap((file) => [...code.load(file)]))]));
  const evaluator = new Evaluator(code);

  const methods = new Set(detectors.flatMap((detector) => detector.methods));

  const clients: Client[] = [];
  const listeners = new Map<string, { service: Omit<ServiceFinding, "entry" | "kind"> }[]>();
  const workers = new Map<string, { site: Site; framework: ServiceFinding["framework"] }[]>();
  const processes = new Map<string, Site[]>();
  const untracedListens = new Map<string, { site: Site; portEnvs: string[] }[]>();
  const expressApps = new Set<string>();
  const push = <T>(map: Map<string, T[]>, key: string, value: T) => void (map.get(key)?.push(value) ?? map.set(key, [value]));

  for (const path of code.paths) {
    // Apps sometimes export test helpers from real modules. Loading them does not make them part of the service.
    if (code.file(path).minified || TEST_CODE.test(relative(root, path))) continue;
    forEachCall(code.file(path).source, (node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && !methods.has(node.expression.name.text)) return;
      const callees = calleesOf(node, evaluator);
      if (ts.isCallExpression(node) && lastName(node.expression) === "listen" && callees.every((value) => value.kind === "unknown" || (value.kind === "external" && /^https?$/.test(rootOf(value).pkg))))
        push(untracedListens, path, { site: code.site(node, "listen"), portEnvs: portOf(evaluator, node.arguments[0]) });
      if (callees.some((value) => value.kind === "external" && value.pkg === "express" && !value.callee && value.members.length === 0)) expressApps.add(path);
      for (const callee of callees) {
        const value = callee.kind === "global" ? ({ kind: "external", pkg: `global:${callee.name}`, members: [] } as const) : callee;
        if (value.kind !== "external") continue;
        const call: PackageCall = { callee: { ...value, members: [...value.members] }, call: { node, args: node.arguments ?? [], scope: {} }, isNew: ts.isNewExpression(node) || node.expression.kind === ts.SyntaxKind.SuperKeyword, evaluator, code };
        for (const detector of detectors) {
          if (detector.connection?.(call))
            evaluator.scopesAround(node).forEach(({ scope, used }, caller, all) => {
              const connection = detector.connection!({ ...call, call: { ...call.call, scope } })!;
              const { envs, parts, unresolved } = connection.address;
              if (!used && envs.size === 0 && all.some((other) => other.used)) return;
              clients.push({ type: connection.type, envs, parts, unresolved, choice: choiceAround(node), question: connection.question, caller, file: path, site: code.site(node, detector.name) });
            });
          const listener = detector.listener?.(call);
          if (listener) push(listeners, path, { service: { framework: listener.framework, confidence: "high", portEnvs: listener.portEnvs, sites: [code.site(node, detector.name)] } });
          if (detector.process?.(call)) push(processes, path, code.site(node, detector.name));
          if (detector.worker?.(call)) push(workers, path, { site: code.site(node, detector.name), framework: detector.name as ServiceFinding["framework"] });
        }
      }
    });
    // Nest makes injected classes itself, so `class PrismaService extends PrismaClient` has no `new` to find.
    forEachClass(code.file(path).source, (node) => {
      if (!ts.getDecorators(node)?.length || node.members.some(ts.isConstructorDeclaration)) return;
      const parent = evaluator.packageParent(node);
      if (!parent) return;
      const extended = node.heritageClauses![0]!.types[0]! as unknown as ts.NewExpression;
      for (const detector of detectors) {
        const connection = detector.connection?.({ callee: parent, call: { node: extended, args: [], scope: {} }, isNew: true, evaluator, code });
        if (connection) clients.push({ type: connection.type, ...connection.address, question: connection.question, caller: 0, file: path, site: code.site(extended, detector.name) });
      }
    });
  }

  const services: ServiceFinding[] = [];
  for (const [entry, files] of reached) {
    const name = relative(root, entry.file);
    const web = [...files].flatMap((file) => listeners.get(file) ?? []).map((item) => item.service);
    const exported = web.length === 0 ? exportedApp(entry, code, evaluator) : undefined;
    if (exported) web.push(exported);
    if (web.length > 0) {
      const [first] = web as [(typeof web)[number]];
      services.push({ ...first, kind: "web", entry: name, portEnvs: unique(web.flatMap((item) => item.portEnvs)), sites: uniqueSites(web.flatMap((item) => item.sites)) });
      continue;
    }
    // An Express app is made and something listens, but the two could not be connected. Ask, because either guess could be wrong.
    const listens = [...files].flatMap((file) => untracedListens.get(file) ?? []);
    if (listens[0] && [...files].some((file) => expressApps.has(file))) {
      services.push({
        kind: "web",
        entry: name,
        framework: "express",
        confidence: "medium",
        portEnvs: unique(listens.flatMap((item) => item.portEnvs)),
        sites: uniqueSites(listens.map((item) => item.site)),
        question: "This makes an Express app and starts a server, but the link between them could not be followed. Is it a web service?",
      });
      continue;
    }
    const consumers = [...files].flatMap((file) => workers.get(file) ?? []);
    const contexts = [...files].flatMap((file) => processes.get(file) ?? []);
    if (contexts.length > 0) {
      // A Nest app without a server is either a worker or a script that ends. What it consumes says which.
      const consumes = consumers.length > 0 || [...files].some((file) => code.file(file).consumesQueue);
      services.push({ kind: "worker", entry: name, framework: "nestjs", confidence: consumes ? "high" : "medium", portEnvs: [], sites: uniqueSites(contexts), ...(!consumes && { question: "This starts a Nest app with no web server. Does it stay running?" }) });
      continue;
    }
    if (consumers[0]) services.push({ kind: "worker", entry: name, framework: consumers[0].framework, confidence: "high", portEnvs: [], sites: uniqueSites(consumers.map((item) => item.site)) });
  }

  const readable = code.paths.filter((path) => !code.file(path).minified && !TEST_CODE.test(relative(root, path)));
  const allSettings = findSettings(readable, code, evaluator);
  for (const path of readable) clients.push(...directCalls(path, code, allSettings.filter((item) => item.files.has(path)).map((item) => item.name)));
  const usedBy = (files: Set<string>) => [...reached].filter(([, loaded]) => [...files].some((file) => loaded.has(file))).map(([entry]) => relative(root, entry.file));
  const resources = groupClients(clients, usedBy, storageChoice(clients, allSettings));
  const explained = new Set([...resources.flatMap((item) => item.envs), ...services.flatMap((item) => item.portEnvs)]);
  const settings = allSettings.filter((item) => !explained.has(item.name));
  return {
    services,
    resources,
    settings: settings.map(({ name, required, fallback, sites, files }) => ({ name, required, fallback, sites: uniqueSites(sites), usedBy: usedBy(files) })),
    entries: entries.map((entry) => relative(root, entry.file)),
    filesScanned: code.paths.length,
    warnings: [
      ...unsupportedApps(root, packages, addedEntries),
      ...code.missing,
      ...new Set(untracedClients(clients)),
      ...code.paths.filter((path) => code.file(path).loadsByName && !code.file(path).minified).map((path) => `${relative(root, path)} loads a module by a name worked out while the app runs, so that module may not have been read`),
    ].sort(),
  };
}

const STORAGE_HOST = /\b(storage\.googleapis\.com)\b|\bs3[.-][a-z0-9.${}-]*amazonaws\.com\b|\br2\.cloudflarestorage\.com\b/i;

/**
 * Finds a file that calls a storage service itself, with no library. The address alone proves nothing, because pages
 * often link to public files. So the file must also read a variable named like a bucket, and even then it is a question.
 */
function directCalls(path: string, code: Codebase, names: string[]): Client[] {
  const buckets = names.filter((name) => /BUCKET/.test(name));
  if (buckets.length === 0 || !STORAGE_HOST.test(code.file(path).source.text)) return [];
  let found: { node: ts.Node; type: string } | undefined;
  const visit = (node: ts.Node) => {
    if (found) return;
    const match = ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) ? STORAGE_HOST.exec(node.getText()) : null;
    if (match) found = { node, type: match[1] ? "gcs" : "s3" };
    else ts.forEachChild(node, visit);
  };
  visit(code.file(path).source);
  if (!found) return [];
  const { node, type } = found;
  // GCS_KEY goes with GCS_BUCKET.
  const prefixes = buckets.flatMap((name) => /^([A-Z0-9]+_)/.exec(name)?.[1] ?? []).filter((prefix) => prefix !== "BUCKET_");
  const envs = names.filter((name) => buckets.includes(name) || prefixes.some((prefix) => name.startsWith(prefix)));
  return [{
    type, envs: new Set(envs), parts: new Map(envs.map((name) => [name, bucketPartFromName(type, name)])), unresolved: new Set(),
    question: `This uses the address of ${type === "gcs" ? "Google Cloud Storage" : "S3 storage"} directly. Does the app keep files in the bucket named by ${buckets.join(", ")}?`,
    caller: 0, file: path, site: code.site(node, "direct calls"),
  }];
}

/** Bun and Cloudflare Workers serve whatever the entry file exports, with no call to listen. */
function exportedApp(entry: Entry, code: Codebase, evaluator: Evaluator): Omit<ServiceFinding, "entry" | "kind"> | undefined {
  const exported = [...evaluator.readExport(entry.file, ["default"]), ...evaluator.readExport(entry.file, ["default", "fetch"])];
  if (!exported.some((value) => frameworkOf(value) === "hono")) return undefined;
  const node = code.file(entry.file).exports.get("default");
  const site = code.site(node && "node" in node ? node.node : code.file(entry.file).source, "hono");
  const portEnvs = unique(evaluator.readExport(entry.file, ["default", "port"]).flatMap((value) => (value.kind === "env" ? [value.name] : [])));
  const onWorkers = ["wrangler.toml", "wrangler.json", "wrangler.jsonc"].some((name) => existsSync(join(entry.pkg.dir, name)) || existsSync(join(dirname(entry.file), name)));
  return {
    framework: "hono",
    confidence: onWorkers ? "medium" : "high",
    portEnvs,
    sites: [site],
    ...(onWorkers && { question: "This app looks set up for Cloudflare Workers. Should it run as a Node service?" }),
  };
}

/**
 * Turns clients into resources. Clients that share a variable share a resource. The best supported resource of each
 * type is certain, because the app cannot work without it. Any further one is a question: a second variable may point
 * at another database or at the same one, and code cannot say which.
 */
function groupClients(clients: Client[], usedBy: (files: Set<string>) => string[], choice?: string): ResourceFinding[] {
  const findings: ResourceFinding[] = [];
  for (const type of plugins.map((plugin) => plugin.resource.type)) {
    const ofType = clients.filter((client) => client.type === type);
    if (isBucket(type)) {
      findings.push(...groupBuckets(type, ofType, usedBy, choice));
      continue;
    }
    const groups: { envs: Set<string>; clients: Client[] }[] = [];
    for (const client of ofType.filter((item) => item.envs.size > 0)) {
      const same = groups.filter((group) => [...client.envs].some((name) => group.envs.has(name)) || group.clients.some((other) => client.choice && other.choice === client.choice && other.caller === client.caller));
      const merged = { envs: new Set([...same.flatMap((group) => [...group.envs]), ...client.envs]), clients: [...same.flatMap((group) => group.clients), client] };
      for (const group of same) groups.splice(groups.indexOf(group), 1);
      groups.push(merged);
    }
    // With no variable to tell them apart, untraced clients are assumed to be the resource already found.
    const untraced = ofType.filter((item) => item.envs.size === 0);
    if (groups.length === 0 && untraced.length > 0) groups.push({ envs: new Set(), clients: untraced });

    groups.sort((a, b) => score(b) - score(a));
    // An address that led nowhere may be a database of its own, so it is asked about and not dropped.
    const lost = untraced.filter((client) => client.unresolved.size > 0);
    if (lost.length > 0 && groups[0]!.envs.size > 0) groups.push({ envs: new Set(), clients: lost });
    groups.forEach((group, index) => {
      const first = groups[0]!;
      const unproven = group.clients.every((client) => client.question) ? group.clients[0]!.question : undefined;
      findings.push({
        type,
        confidence: index === 0 && !unproven ? "high" : "medium",
        envs: [...group.envs].sort(),
        parts: Object.fromEntries(group.clients.flatMap((client) => [...client.parts]).sort(([a], [b]) => a.localeCompare(b))),
        sites: uniqueSites(group.clients.map((client) => client.site)),
        usedBy: usedBy(new Set(group.clients.map((client) => client.file))),
        unresolved: unique([...group.clients.flatMap((client) => [...client.unresolved])]),
        ...(index === 0 && unproven && { question: unproven }),
        ...(index > 0 && { question: `${group.envs.size === 0 ? "The address here could not be traced. " : ""}Is this a separate ${type} database, or the same one as ${[...first.envs].sort().join(", ")}?` }),
      });
    });
  }
  return findings;
}

/**
 * Buckets are told apart by the variable that names them, and by nothing else: one login often opens several, and the
 * client that logs in is usually made apart from the calls that name a bucket. `choice` is why none of them is certain.
 */
function groupBuckets(type: string, clients: Client[], usedBy: (files: Set<string>) => string[], choice?: string): ResourceFinding[] {
  if (clients.length === 0) return [];
  const isName = (client: Client, name: string) => client.parts.get(name) === "bucket";
  const using = (name: string) => clients.filter((client) => isName(client, name));
  const names = unique(clients.flatMap((client) => [...client.envs].filter((name) => isName(client, name)))).sort((a, b) => using(b).length - using(a).length || a.length - b.length || a.localeCompare(b));
  // The login belongs to the first bucket. The others add only their own name.
  const login = clients.flatMap((client) => [...client.parts].filter(([, part]) => part !== "bucket"));
  return (names.length > 0 ? names : [undefined]).map((name, index) => {
    const own = clients.filter((client) => (name && isName(client, name)) || (index === 0 && ![...client.parts.values()].includes("bucket")));
    const parts = [...(name ? [[name, "bucket"] as [string, Part]] : []), ...(index === 0 ? login : [])];
    const unproven = own.every((client) => client.question) ? own[0]!.question : undefined;
    const question = index === 0 ? (unproven ?? choice) : `Is this a separate bucket, or the same one as ${names[0]}?`;
    return {
      type,
      confidence: question ? "medium" : "high",
      envs: unique(parts.map(([env]) => env)).sort(),
      parts: Object.fromEntries(parts.sort(([x], [y]) => x.localeCompare(y))),
      sites: uniqueSites(own.map((client) => client.site)),
      usedBy: usedBy(new Set(own.map((client) => client.file))),
      unresolved: unique(own.flatMap((client) => [...client.unresolved])),
      ...(question && { question }),
    };
  });
}

/** Set when an app picks its storage while it runs, so finding the code for one kind does not prove that it is used. */
function storageChoice(clients: Client[], settings: { name: string }[]): string | undefined {
  const setting = settings.find((item) => /(^|_)(STORAGE|UPLOADS?|FILES?|MEDIA|BLOB|BUCKET)_(\w+_)?(DRIVER|PROVIDER|TYPE|BACKEND|KIND|ADAPTER)$/.test(item.name))?.name;
  if (setting) return `${setting} chooses where this app keeps its files. Is this the one it uses?`;
  return new Set(clients.map((client) => client.type).filter(isBucket)).size > 1 ? "The code can use more than one kind of storage. Is this one it uses?" : undefined;
}

/** Prefers the usual variable names, then whichever is used most. */
function score(group: { envs: Set<string>; clients: Client[] }): number {
  const usual = [...group.envs].some((name) => /^(DATABASE_URL|POSTGRES(QL)?_URL|DATABASE_HOST|DB_HOST|POSTGRES_HOST|PGHOST|REDIS_URL|REDIS_HOST|REDIS_URI)$/.test(name));
  return (usual ? 1000 : 0) + group.clients.length;
}

/** Says which clients were set aside because their address is unknown, so that a database is never dropped in silence. */
function untracedClients(clients: Client[]): string[] {
  return clients.filter((client) => client.envs.size === 0 && client.unresolved.size > 0).map(({ type, site }) => `${site.file}:${site.line} connects to ${type}, but its address could not be traced to a variable`);
}

function portOf(evaluator: Evaluator, arg: ts.Expression | undefined): string[] {
  if (!arg) return [];
  const values = evaluator.evaluate(arg).flatMap((value) => (value.kind === "object" ? evaluator.evaluate(value.node, ["port"], value.scope) : [value]));
  return unique(values.flatMap((value) => (value.kind === "env" ? [value.name] : [])));
}

/** What a call runs. A subclass of a package's class counts as that class, at `super(...)` or at `new` if it has no constructor. */
function calleesOf(node: CallLike, evaluator: Evaluator): Value[] {
  if (node.expression.kind === ts.SyntaxKind.SuperKeyword) {
    const parent = evaluator.packageParent(enclosingClass(node)!);
    return parent ? [parent] : [];
  }
  return evaluator.evaluate(node.expression).flatMap((value) => {
    if (value.kind !== "class" || value.node.members.some(ts.isConstructorDeclaration)) return [value];
    return evaluator.packageParent(value.node) ?? [];
  });
}

function forEachClass(root: ts.Node, visitClass: (node: ts.ClassLikeDeclaration) => void): void {
  const visit = (node: ts.Node) => {
    if (ts.isClassLike(node)) visitClass(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
}

const TEST_CODE = /(^|\/)(tests?|__tests__|__mocks__|e2e|specs?)\/|\.(test|spec|e2e)\.[cm]?[jt]sx?$/;

/**
 * Finds the choice a client belongs to: `a ? new Redis(x) : new Redis(y)`, or a function that returns a different
 * client from each branch.
 */
function choiceAround(node: ts.Node): ts.Node | undefined {
  let at = node;
  let choice: ts.Node | undefined;
  while (ts.isParenthesizedExpression(at.parent) || ts.isAsExpression(at.parent) || ts.isAwaitExpression(at.parent) || ts.isConditionalExpression(at.parent)) {
    at = at.parent;
    if (ts.isConditionalExpression(at)) choice = at;
  }
  if (!ts.isReturnStatement(at.parent)) return choice;
  for (at = at.parent; at; at = at.parent) if (ts.isFunctionLike(at)) return at;
  return choice;
}

const unique = <T>(items: T[]) => [...new Set(items)];

function uniqueSites(sites: Site[]): Site[] {
  return [...new Map(sites.map((site) => [`${site.file}:${site.line}`, site])).values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}
