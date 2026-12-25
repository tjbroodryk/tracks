import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { ts } from "ts-morph";

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/** Folders that never hold a deployable app of their own. */
const SKIPPED_FOLDERS = new Set([
  "node_modules", "dist", "build", "out", "coverage", "vendor", "generated", "test", "tests", "__tests__",
  "e2e", "fixtures", "__fixtures__", "examples", "example", "templates", "docs",
]);

export interface Package {
  dir: string;
  name?: string;
  json: Record<string, any>;
}

export function isFile(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    // Thrown for a path that goes through a file, such as package.json/index.ts.
    return false;
  }
}

export function readText(path: string): string | undefined {
  return isFile(path) ? readFileSync(path, "utf8") : undefined;
}

/** Reads JSON that may have comments and trailing commas, such as tsconfig.json. */
export function readJson(path: string): Record<string, any> | undefined {
  const text = readText(path);
  if (text === undefined) return undefined;
  const { config } = ts.parseConfigFileTextToJson(path, text);
  return config && typeof config === "object" ? config : undefined;
}

/** Finds every package.json under root, including ones no workspace lists. */
export function findPackages(root: string, maxDepth = 5): Package[] {
  const found: Package[] = [];
  const visit = (dir: string, depth: number) => {
    const json = readJson(join(dir, "package.json"));
    if (json) found.push({ dir, name: json.name, json });
    if (depth === maxDepth) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || SKIPPED_FOLDERS.has(entry.name)) continue;
      visit(join(dir, entry.name), depth + 1);
    }
  };
  visit(root, 0);
  return found;
}

/**
 * Finds the source file an import or command means. Handles a missing extension, a folder with an index file, and
 * `./x.js` written for a file that is really `x.ts`.
 */
export function findSource(path: string): string | undefined {
  const written = SOURCE_EXTENSIONS.find((ext) => path.endsWith(ext));
  if (written) {
    const stem = path.slice(0, -written.length);
    const typed = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] }[written] ?? [];
    for (const ext of typed) if (isFile(stem + ext)) return stem + ext;
    if (isFile(path)) return path.endsWith(".d.ts") ? undefined : path;
  }
  for (const ext of SOURCE_EXTENSIONS) if (isFile(path + ext)) return path + ext;
  for (const ext of SOURCE_EXTENSIONS) if (isFile(join(path, `index${ext}`))) return join(path, `index${ext}`);
  return undefined;
}

const BUILD_FOLDER = /^(dist|build|out|lib|output|\.output|\.build)$/;

/** Maps a built file such as dist/server.js back to the source it came from. */
export function findSourceOfBuilt(path: string, pkgDir: string, buildInputs: string[]): string | undefined {
  // Some projects keep their source in a folder called lib.
  if (/\.[cm]?tsx?$/.test(path) && !path.endsWith(".d.ts") && isFile(path)) return path;
  const relative = path.startsWith(pkgDir + "/") ? path.slice(pkgDir.length + 1) : undefined;
  if (relative === undefined) return findSource(path);
  const parts = relative.split("/");
  const at = parts.findIndex((part) => BUILD_FOLDER.test(part));
  if (at === -1) return findSource(path);

  const before = parts.slice(0, at);
  const after = parts.slice(at + 1).join("/");
  const stem = basename(after).replace(/\.[^.]+$/, "");
  const sameName = buildInputs.filter((input) => basename(input).replace(/\.[^.]+$/, "") === stem);
  if (sameName.length === 1) return sameName[0];

  const rootDir = readJson(join(pkgDir, "tsconfig.json"))?.compilerOptions?.rootDir;
  const candidates = [
    ...(typeof rootDir === "string" ? [join(rootDir, after)] : []),
    join(...before, "src", after),
    join(...before, after),
    join("src", basename(after)),
  ];
  for (const candidate of candidates) {
    const source = findSource(resolve(pkgDir, candidate));
    if (source) return source;
  }
  return buildInputs.length === 1 ? buildInputs[0] : undefined;
}

export function nearest(dir: string, file: string, stopAt: string): string | undefined {
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, file))) return join(at, file);
    if (at === stopAt || at === dirname(at)) return undefined;
  }
}
