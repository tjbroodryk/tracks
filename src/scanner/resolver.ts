import { dirname, join, resolve } from "node:path";
import { findSource, findSourceOfBuilt, nearest, readJson, type Package } from "./files";

export type Resolution = { file: string } | { external: string } | { missing: string };

interface PathMapping {
  base: string;
  paths: [pattern: string, targets: string[]][];
  baseUrl?: string;
}

/** Resolves import specifiers to source files without needing node_modules to be installed. */
export class Resolver {
  private configs = new Map<string, PathMapping>();
  private byName: Map<string, Package>;

  constructor(private root: string, packages: Package[], private prismaOutputs: string[] = []) {
    this.byName = new Map(packages.filter((pkg) => pkg.name).map((pkg) => [pkg.name!, pkg]));
  }

  /** The path a specifier points at, whether or not anything is there. */
  pathOf(specifier: string, fromFile: string): string | undefined {
    const dir = dirname(fromFile);
    if (specifier.startsWith(".")) return resolve(dir, specifier);
    const mapping = this.mappingFor(dir);
    for (const [pattern, targets] of mapping.paths) {
      const rest = match(pattern, specifier);
      if (rest !== undefined && targets[0]) return resolve(mapping.base, targets[0].replace("*", rest));
    }
    return mapping.baseUrl && resolve(mapping.baseUrl, specifier);
  }

  resolve(specifier: string, fromFile: string): Resolution {
    // A generated Prisma client is a package in all but name, and in a fresh clone it is not there yet.
    if (this.prismaOutputs.length > 0) {
      const path = this.pathOf(specifier, fromFile);
      if (path && this.prismaOutputs.some((output) => path === output || path.startsWith(`${output}/`))) return { external: "@prisma/client" };
    }
    const dir = dirname(fromFile);
    if (specifier.startsWith(".") || specifier.startsWith("/")) {
      const file = findSource(resolve(dir, specifier));
      return file ? { file } : { missing: specifier };
    }

    const mapping = this.mappingFor(dir);
    for (const [pattern, targets] of mapping.paths) {
      const rest = match(pattern, specifier);
      if (rest === undefined) continue;
      for (const target of targets) {
        const file = findSource(resolve(mapping.base, target.replace("*", rest)));
        if (file) return { file };
      }
    }

    if (specifier.startsWith("#")) {
      const json = nearest(dir, "package.json", this.root);
      const imports = json ? readJson(json)?.imports : undefined;
      if (json && imports) {
        const file = this.fromExports(imports, specifier, dirname(json));
        if (file) return { file };
      }
      return { missing: specifier };
    }

    const name = packageName(specifier);
    const local = this.byName.get(name);
    if (local) {
      const file = this.inPackage(local, specifier.slice(name.length + 1));
      return file ? { file } : { missing: specifier };
    }

    if (mapping.baseUrl) {
      const file = findSource(resolve(mapping.baseUrl, specifier));
      if (file) return { file };
    }
    return { external: name === ".prisma" ? "@prisma/client" : name.replace(/^node:/, "") };
  }

  private inPackage(pkg: Package, subpath: string): string | undefined {
    const { exports, main, module, source, types } = pkg.json;
    if (exports !== undefined) {
      const map = typeof exports === "string" || !Object.keys(exports).some((key) => key.startsWith(".")) ? { ".": exports } : exports;
      const file = this.fromExports(map, subpath ? `./${subpath}` : ".", pkg.dir);
      if (file) return file;
    }
    const guesses = subpath ? [subpath, `src/${subpath}`] : [source, main, module, types?.replace(/\.d\.ts$/, ".ts"), "src/index", "index"];
    for (const guess of guesses) {
      if (typeof guess !== "string") continue;
      const file = findSourceOfBuilt(resolve(pkg.dir, guess), pkg.dir, []);
      if (file) return file;
    }
    return undefined;
  }

  private fromExports(map: Record<string, unknown>, key: string, dir: string): string | undefined {
    for (const [pattern, target] of Object.entries(map)) {
      const rest = match(pattern, key);
      if (rest === undefined) continue;
      for (const path of leaves(target)) {
        const file = findSourceOfBuilt(resolve(dir, path.replaceAll("*", rest)), dir, []);
        if (file) return file;
      }
    }
    return undefined;
  }

  /** Path aliases from the closest tsconfig.json, following `extends`. */
  private mappingFor(dir: string): PathMapping {
    const cached = this.configs.get(dir);
    if (cached) return cached;
    const path = nearest(dir, "tsconfig.json", this.root);
    const mapping = path ? this.readMapping(path) : undefined;
    const result = mapping ?? { base: dir, paths: [] };
    this.configs.set(dir, result);
    return result;
  }

  private readMapping(path: string, depth = 0): PathMapping | undefined {
    const json = readJson(path);
    if (!json || depth > 5) return undefined;
    const dir = dirname(path);
    let inherited: PathMapping | undefined;
    for (const parent of [json.extends ?? []].flat()) {
      const target = typeof parent !== "string" ? undefined : this.configPath(parent, dir);
      if (target) inherited = this.readMapping(target, depth + 1) ?? inherited;
    }
    // Vite and similar templates keep aliases in a referenced config, not in the root one.
    for (const reference of json.references ?? []) {
      if (json.compilerOptions?.paths || typeof reference?.path !== "string") continue;
      const target = resolve(dir, reference.path);
      const referenced = target.endsWith(".json") && dirname(target) === dir ? this.readMapping(target, depth + 1) : undefined;
      if (referenced?.paths.length) inherited ??= referenced;
    }
    const { paths, baseUrl } = json.compilerOptions ?? {};
    const resolvedBase = typeof baseUrl === "string" ? resolve(dir, baseUrl) : inherited?.baseUrl;
    if (!paths) return inherited ? { ...inherited, baseUrl: resolvedBase } : { base: dir, paths: [], baseUrl: resolvedBase };
    return { base: resolvedBase ?? dir, paths: Object.entries<string[]>(paths), baseUrl: resolvedBase };
  }

  private configPath(specifier: string, dir: string): string | undefined {
    if (specifier.startsWith(".")) return specifier.endsWith(".json") ? resolve(dir, specifier) : resolve(dir, `${specifier}.json`);
    const pkg = this.byName.get(packageName(specifier));
    if (!pkg) return undefined;
    const rest = specifier.slice(pkg.name!.length + 1) || "tsconfig.json";
    return join(pkg.dir, rest.endsWith(".json") ? rest : `${rest}.json`);
  }
}

function packageName(specifier: string): string {
  return specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
}

/** Matches "@/*" against "@/lib/db" and returns "lib/db", or "" for an exact match. */
function match(pattern: string, value: string): string | undefined {
  const star = pattern.indexOf("*");
  if (star === -1) return pattern === value ? "" : undefined;
  const [start, end] = [pattern.slice(0, star), pattern.slice(star + 1)];
  return value.length >= start.length + end.length && value.startsWith(start) && value.endsWith(end) ? value.slice(start.length, value.length - end.length) : undefined;
}

/** All file paths in an exports entry, whatever conditions they sit under. */
function leaves(target: unknown): string[] {
  if (typeof target === "string") return [target];
  if (Array.isArray(target)) return target.flatMap(leaves);
  return target && typeof target === "object" ? Object.values(target).flatMap(leaves) : [];
}
