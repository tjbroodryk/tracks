import { readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { isFile, readText, type Package } from "./files";

/** A Prisma schema. It says which database the client talks to, and which variables hold the address. */
export interface PrismaSchema {
  /** The package it belongs to. */
  dir: string;
  provider: string;
  envs: string[];
  /** Where the generated client goes. It is usually not committed, so imports of it look missing. */
  outputs: string[];
  site: { file: string; line: number };
}

/** Finds each package's schema: where prisma.config.ts or package.json says, or in the usual places. */
export function findPrismaSchemas(root: string, packages: Package[]): PrismaSchema[] {
  return packages.flatMap((pkg) => {
    const configPath = ["prisma.config.ts", "prisma.config.js", "prisma.config.mts", ".config/prisma.ts"].map((name) => join(pkg.dir, name)).find(isFile);
    const config = (configPath && readText(configPath)) ?? "";
    const named = /\bschema\s*:\s*(?:path\.)?(?:join\()?\s*["'`]([^"'`]+)["'`](?:\s*,\s*["'`]([^"'`]+)["'`])?/.exec(config)?.slice(1).filter(Boolean).join("/") ?? pkg.json.prisma?.schema;
    const flagged = Object.values<unknown>(pkg.json.scripts ?? {}).flatMap((command) => (typeof command === "string" && /--schema[= ]+["']?([\w@./-]+)/.exec(command)?.[1]) || []);
    const places = [named, ...flagged, "prisma/schema.prisma", "schema.prisma", "prisma/schema", "prisma"].flatMap((item) => (typeof item === "string" ? [resolve(pkg.dir, item)] : []));
    const files = places.map(schemaFiles).find((found) => found.length > 0) ?? [];
    const parts = files.map((file) => ({ file, text: (readText(file) ?? "").replace(/\/\/.*$/gm, "") }));
    const source = parts.find(({ text }) => /^\s*datasource\s+\w+\s*\{/m.test(text));
    if (!source) return [];

    const block = /^\s*datasource\s+\w+\s*\{([^}]*)\}/m.exec(source.text)!;
    const provider = /\bprovider\s*=\s*"(\w+)"/.exec(block[1]!)?.[1] ?? "";
    const envs = [...block[1]!.matchAll(/\b(?:url|directUrl)\s*=\s*env\("(\w+)"\)/g)].map((match) => match[1]!);
    // Prisma 7 moved the address out of the schema and into prisma.config.ts.
    const inConfig = /\bdatasource\s*:\s*\{([^}]*)\}/.exec(config)?.[1] ?? "";
    for (const [, a, b, c] of inConfig.matchAll(/\b(?:url|directUrl)\s*:\s*(?:env\(\s*["'`](\w+)["'`]\s*\)|process\.env\.(\w+)|process\.env\[["'`](\w+)["'`]\])/g)) envs.push((a ?? b ?? c)!);
    const outputs = parts.flatMap(({ file, text }) => [...text.matchAll(/^\s*generator\s+\w+\s*\{([^}]*)\}/gm)].flatMap(([, body]) => {
      const output = /prisma-client/.test(body!) ? /\boutput\s*=\s*"([^"]+)"/.exec(body!)?.[1] : undefined;
      return output ? [resolve(dirname(file), output)] : [];
    }));
    return [{ dir: pkg.dir, provider, envs: [...new Set(envs)], outputs, site: { file: relative(root, source.file), line: source.text.slice(0, block.index).split("\n").length + (block[0].startsWith("\n") ? 1 : 0) } }];
  });
}

/** A schema can be one file or a folder of them. */
function schemaFiles(path: string): string[] {
  if (isFile(path)) return path.endsWith(".prisma") ? [path] : [];
  try {
    return readdirSync(path, { withFileTypes: true, recursive: true }).filter((item) => item.isFile() && item.name.endsWith(".prisma")).map((item) => join(item.parentPath, item.name));
  } catch {
    return [];
  }
}
