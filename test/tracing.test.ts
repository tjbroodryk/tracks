import { expect, test } from "bun:test";
import { resources, scanCode, scanFiles } from "./helpers";

const USE = (value: string) => `import Redis from "ioredis"; new Redis(${value});`;

/** Ways real apps carry a variable to the client. Every one must end at R. */
const inOneFile: [name: string, code: string][] = [
  ["a constant", `const url = process.env.R; ${USE("url")}`],
  ["brackets", USE(`process.env["R"]`)],
  ["destructuring", `const { R } = process.env; ${USE("R")}`],
  ["destructuring with a new name and default", `const { R: url = "x" } = process.env; ${USE("url")}`],
  ["a fallback", USE(`process.env.R || "redis://localhost"`)],
  ["a choice", USE(`process.env.R ? process.env.R : "redis://localhost"`)],
  ["a template", USE("`redis://${process.env.R}:6379`")],
  ["trimming", USE(`process.env.R?.trim()`)],
  ["a variable set later", `let url: string | undefined; url = process.env.R; ${USE("url")}`],
  ["a config object", `const config = { redis: { url: process.env.R } }; ${USE("config.redis.url")}`],
  ["a frozen config object", `const config = Object.freeze({ url: process.env.R }); ${USE("config.url")}`],
  ["spread options", `const base = { host: process.env.R }; ${USE("{ ...base, lazyConnect: true }")}`],
  ["a function that builds config", `function load() { return { url: process.env.R }; } ${USE("load().url")}`],
  ["a function given the environment", `const load = (env: any) => ({ url: env.R }); ${USE("load(process.env).url")}`],
  ["a helper that takes the name", `function need(name: string) { const v = process.env[name]; if (!v) throw 1; return v; } ${USE(`need("R")`)}`],
  ["a name built from a known prefix", "const read = (prefix: string) => process.env[`${prefix}R`]; " + USE(`read("")`)],
  ["a class field", `class Config { url = process.env.R; } const c = new Config(); ${USE("c.url")}`],
  ["a static field", `class Config { static url = process.env.R; } ${USE("Config.url")}`],
  ["a getter", `class Config { get url() { return process.env.R; } } ${USE("new Config().url")}`],
  ["a constructor", `class Config { url: any; constructor(env: any) { this.url = env.R; } } ${USE("new Config(process.env).url")}`],
  ["a parameter", `import Redis from "ioredis"; function connect(url: string) { return new Redis(url); } connect(process.env.R!);`],
  ["a class that wraps the client", `import Redis from "ioredis"; class Cache { client: Redis; constructor(private url: string) { this.client = new Redis(this.url); } } new Cache(process.env.R!);`],
  ["a URL taken apart", `const u = new URL(process.env.R!); ${USE("{ host: u.hostname, port: Number(u.port) }")}`],
  ["zod parse", `import { z } from "zod"; const env = z.object({ R: z.string() }).parse(process.env); ${USE("env.R")}`],
  ["zod safeParse", `import { z } from "zod"; const s = z.object({ R: z.string() }); const r = s.safeParse(process.env); if (!r.success) throw 1; const env = r.data; ${USE("env.R")}`],
  ["zod transform", `import { z } from "zod"; const env = z.object({ R: z.string() }).transform((e) => ({ redisUrl: e.R })).parse(process.env); ${USE("env.redisUrl")}`],
  ["zod given named values", `import { z } from "zod"; const env = z.object({ url: z.string() }).parse({ url: process.env.R }); ${USE("env.url")}`],
  ["t3 env", `import { createEnv } from "@t3-oss/env-core"; const env = createEnv({ server: {}, runtimeEnv: process.env }); ${USE("env.R")}`],
  ["envalid", `import { cleanEnv, str } from "envalid"; const env = cleanEnv(process.env, { R: str() }); ${USE("env.R")}`],
  ["env-var", `import env from "env-var"; ${USE(`env.get("R").required().asString()`)}`],
  ["a merge helper", `import merge from "deepmerge"; import { parse } from "pg-connection-string"; const c = merge.all([{ url: process.env.R }, parse("x"), {}].filter((x) => x)) as any; ${USE("c.url")}`],
  ["a lookup table", `const urls: any = { eu: process.env.R }; ${USE("urls[process.env.REGION!]")}`],
  ["a file named by a variable", `import { readFileSync } from "fs"; ${USE(`readFileSync(process.env.R!, "utf8").trim()`)}`],
  ["globalThis", USE("globalThis.process.env.R")],
  ["an Effect helper", `import { Effect } from "effect"; const read = (name: string) => Effect.succeed(process.env[name]); const load = Effect.gen(function* () { const url = yield* read("R"); return { url }; }); ${USE("Effect.runSync(load).url")}`],
  ["Bun.env", USE("Bun.env.R")],
  ["import from process", `import { env } from "node:process"; ${USE("env.R")}`],
];
for (const [name, code] of inOneFile) test(name, () => expect(resources(scanCode(code))).toEqual(["redis high R"]));

const usesEnv = `import { env } from "./env"; ${USE("env.R")}`;
const acrossFiles: [name: string, files: Record<string, string>][] = [
  ["a named export", { "src/index.ts": usesEnv, "src/env.ts": `export const env = { R: process.env.R };` }],
  ["an export list", { "src/index.ts": usesEnv, "src/env.ts": `const local = process.env; export { local as env };` }],
  ["export star", { "src/index.ts": usesEnv, "src/env.ts": `export * from "./real";`, "src/real.ts": `export const env = process.env;` }],
  ["a renamed re-export", { "src/index.ts": usesEnv, "src/env.ts": `export { default as env } from "./real";`, "src/real.ts": `export default process.env;` }],
  ["a .js import of a .ts file", { "src/index.ts": usesEnv.replace("./env", "./env.js"), "src/env.ts": `export const env = process.env;` }],
  ["a folder with an index", { "src/index.ts": usesEnv, "src/env/index.ts": `export const env = process.env;` }],
  ["module.exports", { "src/index.ts": `const { env } = require("./env"); ${USE("env.R")}`, "src/env.js": `module.exports = { env: process.env };` }],
  ["a tsconfig alias", { "src/index.ts": usesEnv.replace("./env", "@/env"), "src/env.ts": `export const env = process.env;`, "tsconfig.json": `{ /* note */ "compilerOptions": { "paths": { "@/*": ["./src/*"], } } }` }],
  ["an inherited tsconfig alias", { "src/index.ts": usesEnv.replace("./env", "@/env"), "src/env.ts": `export const env = process.env;`, "tsconfig.json": `{ "extends": "./base.json" }`, "base.json": `{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }` }],
  ["a package import", { "src/index.ts": usesEnv.replace("./env", "#env"), "src/env.ts": `export const env = process.env;`, "package.json": `{ "scripts": { "start": "node dist/index.js" }, "imports": { "#env": "./dist/env.js" } }` }],
  ["a client from another file", { "src/index.ts": `import { redis } from "./redis"; redis.ping();`, "src/redis.ts": USE("process.env.R") }],
  ["a class re-exported by a local file", { "src/index.ts": `import { Redis } from "./lib"; new Redis(process.env.R!);`, "src/lib.ts": `export { Redis } from "ioredis";` }],
];
for (const [name, files] of acrossFiles) test(`across files: ${name}`, () => expect(resources(scanFiles(files))).toEqual(["redis high R"]));

test("a workspace package", () => {
  const result = scanFiles({
    "package.json": `{ "workspaces": ["apps/*", "packages/*"] }`,
    "apps/api/package.json": `{ "name": "api", "scripts": { "start": "node dist/server.js" } }`,
    "apps/api/src/server.ts": `import { redis } from "@acme/cache/client"; redis.ping();`,
    "packages/cache/package.json": `{ "name": "@acme/cache", "exports": { "./*": { "types": "./dist/*.d.ts", "default": "./dist/*.js" } } }`,
    "packages/cache/src/client.ts": `import Redis from "ioredis"; export const redis = new Redis(process.env.R!);`,
  });
  expect(resources(result)).toEqual(["redis high R"]);
  expect(result.resources[0]!.usedBy).toEqual(["apps/api/src/server.ts"]);
});

test("an address that cannot be traced is reported as unresolved, not guessed", () => {
  const result = scanCode(`import { getSecret } from "vault"; ${USE(`await getSecret("redis")`)}`);
  expect(resources(result)).toEqual(["redis high"]);
  expect(result.resources[0]!.unresolved.length).toBeGreaterThan(0);
});

test("code that refers to itself does not hang the scan", () => {
  const code = `const a: any = () => b(); const b: any = () => a(); let c: any = 1; c = c + c; class X { y: any = this.y; } ${USE("a() || c || new X().y || process.env.R")}`;
  expect(resources(scanCode(code))).toEqual(["redis high R"]);
});
