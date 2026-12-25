import { describe, expect, test } from "bun:test";
import { resources, scanCode, scanFiles } from "./helpers";

const PG = `import { Pool } from "pg";\n`;
const PG_PARTS = "PGDATABASE PGHOST PGPASSWORD PGPORT PGUSER";

describe("must match", () => {
  const cases: [name: string, code: string, expected: string[]][] = [
    ["pg Pool", `${PG}new Pool({ connectionString: process.env.DATABASE_URL });`, ["postgres high DATABASE_URL"]],
    ["pg Client", `import { Client } from "pg"; new Client(process.env.DB);`, ["postgres high DB"]],
    ["pg default import", `import pg from "pg"; new pg.Pool({ connectionString: process.env.DB });`, ["postgres high DB"]],
    ["pg destructured default import", `import pg from "pg"; const { Pool } = pg; new Pool({ connectionString: process.env.DB });`, ["postgres high DB"]],
    ["pg namespace import", `import * as pg from "pg"; new pg.Pool({ connectionString: process.env.DB });`, ["postgres high DB"]],
    ["pg require", `const { Pool } = require("pg"); new Pool({ connectionString: process.env.DB });`, ["postgres high DB"]],
    ["pg renamed import", `import { Pool as P } from "pg"; new P({ connectionString: process.env.DB });`, ["postgres high DB"]],
    ["pg host and port", `${PG}new Pool({ host: process.env.H, port: Number(process.env.P), max: Number(process.env.MAX) });`, ["postgres high H P"]],
    ["pg with no options reads the standard variables", `${PG}new Pool();`, [`postgres high ${PG_PARTS}`]],
    ["pg inside a function that is called later", `${PG}export function connect() { return new Pool({ connectionString: process.env.DB }); }`, ["postgres high DB"]],
    ["postgres.js", `import postgres from "postgres"; postgres(process.env.DB!, { max: 1 });`, ["postgres high DB"]],
    ["postgres.js options", `import postgres from "postgres"; postgres({ host: process.env.H, username: process.env.U });`, ["postgres high H U"]],
    ["drizzle given an address", `import { drizzle } from "drizzle-orm/node-postgres"; drizzle(process.env.DB!);`, ["postgres high DB"]],
    ["drizzle given a connection option", `import { drizzle } from "drizzle-orm/postgres-js"; drizzle({ connection: { url: process.env.DB! } });`, ["postgres high DB"]],
    ["drizzle around a pool counts once", `${PG}import { drizzle } from "drizzle-orm/node-postgres"; drizzle(new Pool({ connectionString: process.env.DB }));`, ["postgres high DB"]],
    ["ioredis", `import Redis from "ioredis"; new Redis(process.env.REDIS_URL);`, ["redis high REDIS_URL"]],
    ["ioredis named import", `import { Redis } from "ioredis"; new Redis(process.env.REDIS_URL!, { db: 1 });`, ["redis high REDIS_URL"]],
    ["ioredis port and host", `import Redis from "ioredis"; new Redis(Number(process.env.RP), process.env.RH);`, ["redis high RH RP"]],
    ["ioredis cluster", `import Redis from "ioredis"; new Redis.Cluster([{ host: process.env.RH, port: 6379 }]);`, ["redis high RH"]],
    ["ioredis subclass", `import Redis from "ioredis"; class Cache extends Redis { constructor() { super(process.env.R!); } } new Cache();`, ["redis high R"]],
    ["ioredis subclass with no constructor", `import Redis from "ioredis"; class Cache extends Redis {} new Cache(process.env.R!);`, ["redis high R"]],
    ["redis", `import { createClient } from "redis"; createClient({ url: process.env.REDIS_URL });`, ["redis high REDIS_URL"]],
    ["redis socket options", `import { createClient } from "redis"; createClient({ socket: { host: process.env.RH, port: Number(process.env.RP) }, password: process.env.RPW });`, ["redis high RH RP RPW"]],
    ["bullmq queue", `import { Queue } from "bullmq"; new Queue("a", { connection: { host: process.env.RH } });`, ["redis high RH"]],
    ["bullmq sharing a client counts once", `import { Queue } from "bullmq"; import Redis from "ioredis"; const connection = new Redis(process.env.R!); new Queue("a", { connection });`, ["redis high R"]],
    ["bull", `import Bull from "bull"; new Bull("a", process.env.R!);`, ["redis high R"]],
    ["bull options", `import Bull from "bull"; new Bull("a", { redis: { host: process.env.RH } });`, ["redis high RH"]],
    ["fixed address is still needed, with nothing to name", `import Redis from "ioredis"; new Redis("redis://localhost");`, ["redis high"]],
  ];
  for (const [name, code, expected] of cases) test(name, () => expect(resources(scanCode(code))).toEqual(expected));
});

test.each([`new Worker(new URL("./job.js", import.meta.url))`, `fork("./job.js")`, `fork(path.join(__dirname, "job.js"))`])("a client in a file started by %s", (start) => {
  expect(resources(scanFiles({ "src/index.ts": start, "src/job.ts": `${PG}new Pool({ connectionString: process.env.DB });` }))).toEqual(["postgres high DB"]);
});

describe("must not match", () => {
  const cases: [name: string, code: string][] = [
    ["an import that is never used", `${PG}console.log("hi");`],
    ["a type import", `import type { Pool } from "pg"; export const f = (pool: Pool) => pool;`],
    ["a class of the same name from elsewhere", `import { Pool } from "generic-pool"; new Pool({ connectionString: process.env.DATABASE_URL });`],
    ["a local class of the same name", `class Pool { constructor(o: object) {} } new Pool({ connectionString: process.env.DATABASE_URL });`],
    ["a local variable hiding the import", `${PG}export function f(Pool: any) { return new Pool({ connectionString: process.env.DB }); }`],
    ["createClient from another package", `import { createClient } from "@supabase/supabase-js"; createClient(process.env.URL!, process.env.KEY!);`],
    ["a browser or thread Worker", `import { Worker } from "worker_threads"; new Worker("./x.js");`],
    ["a variable that only looks like a database", `console.log(process.env.DATABASE_URL, process.env.REDIS_URL);`],
    ["drizzle on another database", `import { drizzle } from "drizzle-orm/libsql"; drizzle(process.env.DATABASE_URL!);`],
    ["drizzle on mysql", `import { drizzle } from "drizzle-orm/mysql2"; drizzle(process.env.DATABASE_URL!);`],
    ["a commented-out connection", `// import { Pool } from "pg"; new Pool({ connectionString: process.env.DB });`],
    ["code in a string", `const example = 'new Pool({ connectionString: process.env.DB })';`],
    ["pg helpers that do not connect", `import { types } from "pg"; types.setTypeParser(20, Number);`],
  ];
  for (const [name, code] of cases) test(name, () => expect(resources(scanCode(code))).toEqual([]));

  test("the standard variables, when an address is given but cannot be followed", () => {
    const result = scanCode(`${PG}import { load } from "vault"; const c: any = {}; for (const k of load()) c[k] = 1; new Pool({ host: c.host, port: c.port });`);
    expect(resources(result)).toEqual(["postgres high"]);
    expect(result.warnings.join()).toContain("src/index.ts:2 connects to postgres");
  });
  test("a client in a file nothing imports", () => {
    expect(resources(scanFiles({ "src/index.ts": `console.log(1);`, "src/unused.ts": `${PG}new Pool({ connectionString: process.env.DB });` }))).toEqual([]);
  });
  test("a test helper that a real module exports", () => {
    expect(resources(scanFiles({ "src/index.ts": `export * from "./test/helper";`, "src/test/helper.ts": `${PG}new Pool({ connectionString: process.env.DB });` }))).toEqual([]);
  });
  test("a client only used in tests and scripts", () => {
    const client = `${PG}new Pool({ connectionString: process.env.DB });`;
    const pkg = JSON.stringify({ scripts: { start: "node dist/index.js", test: "bun test", "db:seed": "tsx scripts/seed.ts", migrate: "tsx scripts/seed.ts" } });
    expect(resources(scanFiles({ "package.json": pkg, "src/index.ts": `console.log(1);`, "test/db.test.ts": client, "scripts/seed.ts": client }))).toEqual([]);
  });
  test("a dependency listed in package.json but not imported", () => {
    const pkg = JSON.stringify({ scripts: { start: "node src/index.js" }, dependencies: { pg: "8", ioredis: "5" } });
    expect(resources(scanFiles({ "package.json": pkg, "src/index.ts": `console.log(1);` }))).toEqual([]);
  });
});

describe("one database or two", () => {
  const two = (a: string, b: string) => `${PG}new Pool({ connectionString: ${a} }); new Pool({ connectionString: ${b} });`;
  test("the same variable is one database", () => expect(resources(scanCode(two("process.env.DATABASE_URL", "process.env.DATABASE_URL")))).toEqual(["postgres high DATABASE_URL"]));
  test("a fallback to the first variable is one database", () => {
    expect(resources(scanCode(two("process.env.DATABASE_URL", "process.env.REPLICA_URL ?? process.env.DATABASE_URL")))).toEqual(["postgres high DATABASE_URL REPLICA_URL"]);
  });
  test("a second variable is a question, never a certainty", () => {
    const result = scanCode(two("process.env.OTHER", "process.env.DATABASE_URL"));
    expect(resources(result)).toEqual(["postgres high DATABASE_URL", "postgres medium OTHER"]);
    expect(result.resources[1]!.question).toContain("DATABASE_URL");
  });
  test("branches that each make a client are one database", () => {
    const code = `import Redis from "ioredis"; export function make() { if (process.env.NODES) return new Redis.Cluster([process.env.NODES]); return new Redis(process.env.REDIS_URL!); }`;
    expect(resources(scanCode(code))).toEqual(["redis high NODES REDIS_URL"]);
    expect(resources(scanCode(`import Redis from "ioredis"; export const r = process.env.A ? new Redis(process.env.A) : new Redis(process.env.B!);`))).toEqual(["redis high A B"]);
  });
  test("a factory called with two addresses makes two clients", () => {
    const code = `import Redis from "ioredis"; const make = (url: string) => new Redis(url); make(process.env.REDIS_URL!); make(process.env.CACHE!);`;
    expect(resources(scanCode(code))).toEqual(["redis high REDIS_URL", "redis medium CACHE"]);
  });
  test("a copy of a client is the same database", () => {
    expect(resources(scanCode(`import Redis from "ioredis"; import { Queue } from "bullmq"; const r = new Redis(process.env.R!); new Queue("q", { connection: r.duplicate() });`))).toEqual(["redis high R"]);
  });
  test("an exported helper that nothing calls adds no question", () => {
    const code = `import Redis from "ioredis"; const make = (o: { url: string }) => new Redis(o.url); export function fromUrl(url: string) { return make({ url }); } make({ url: process.env.R! });`;
    expect(resources(scanCode(code))).toEqual(["redis high R"]);
  });
  test("a second client whose address cannot be followed is a question", () => {
    const code = `import Redis from "ioredis"; import { load } from "vault"; new Redis(process.env.R!); new Redis(load());`;
    expect(resources(scanCode(code))).toEqual(["redis high R", "redis medium"]);
  });
  test("a client with no address adds nothing to one that has it", () => {
    expect(resources(scanCode(`import { createClient } from "redis"; createClient(); createClient({ url: process.env.R });`))).toEqual(["redis high R"]);
  });
});

test("the manifest never sees a secret written in the code", () => {
  const result = scanCode(`${PG}new Pool({ connectionString: process.env.DB ?? "postgres://admin:hunter2@db/app" });`);
  expect(JSON.stringify(result)).not.toContain("hunter2");
});
