import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runPlan } from "../src/local/command";
import { scan } from "../src/scan";
import { resources, scanCode } from "./helpers";

test.each([
  ["new SQL(url)", `import { SQL } from "bun"; new SQL(process.env.DB_URL!);`, ["postgres high DB_URL"]],
  ["Bun.SQL", `new Bun.SQL({ hostname: process.env.H, password: process.env.P });`, ["postgres high H P"]],
  ["no address", `import { SQL } from "bun"; new SQL();`, ["postgres high DATABASE_URL"]],
  ["behind Drizzle, counted once", `import { SQL } from "bun"; import { drizzle } from "drizzle-orm/bun-sql"; drizzle(new SQL(process.env.DB_URL!));`, ["postgres high DB_URL"]],
  ["given to Drizzle", `import { drizzle } from "drizzle-orm/bun-sql"; drizzle(process.env.DB_URL!);`, ["postgres high DB_URL"]],
  ["RedisClient", `import { RedisClient } from "bun"; new RedisClient(process.env.CACHE_URL);`, ["redis high CACHE_URL"]],
  ["SQLite is not Postgres", `import { Database } from "bun:sqlite"; new Database(process.env.FILE);`, []],
  ["another package's SQL", `import { SQL } from "drizzle-orm"; new SQL(process.env.DB_URL);`, []],
] as [string, string, string[]][])("Bun: %s", (_, code, expected) => expect(resources(scanCode(code))).toEqual(expected));

function inNextApp(check: (root: string) => void): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "next-")));
  const files = {
    "package.json": `{ "workspaces": ["apps/*", "packages/*"] }`,
    "bun.lock": "",
    "apps/web/package.json": `{ "scripts": { "dev": "bun --bun next dev", "start": "next start" }, "dependencies": { "@x/db": "workspace:*" } }`,
    "apps/web/next.config.ts": "export default {};",
    "apps/web/src/app/page.tsx": `import { db } from "@x/db"; export default () => <p>{process.env.APP_URL!}{String(db)}</p>;`,
    "apps/web/scripts/seed.ts": `import Redis from "ioredis"; new Redis(process.env.SEED_REDIS!);`,
    "packages/db/package.json": `{ "name": "@x/db", "exports": "./src/index.ts" }`,
    "packages/db/src/index.ts": `import { SQL } from "bun"; export const db = new SQL(process.env.DATABASE_URL!);`,
  };
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    check(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a Next.js app is reported as a gap, never passed over in silence", () => inNextApp((root) => {
  const result = scan(root);
  expect(result.services).toEqual([]);
  expect(result.warnings).toEqual(["apps/web is a Next.js app, which is not detected yet. Add it by hand with apps/web/next.config.ts"]);
}));

test("added by hand, its databases and settings are linked, and its scripts folder is not", () => inNextApp((root) => {
  const result = scan(root, ["apps/web/next.config.ts"]);
  expect(result.warnings).toEqual([]);
  expect(result.resources.map((item) => [item.type, item.envs, item.usedBy])).toEqual([["postgres", ["DATABASE_URL"], ["apps/web/next.config.ts"]]]);
  expect(result.settings.map((item) => item.name)).toEqual(["APP_URL"]);
}));

test("its own dev script starts it", () => inNextApp((root) => expect(runPlan(root, "apps/web/next.config.ts").command).toEqual(["bun", "run", "dev"])));
