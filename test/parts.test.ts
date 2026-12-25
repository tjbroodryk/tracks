import { expect, test } from "bun:test";
import { scanCode } from "./helpers";

/** `dev` fills these in from the database it starts, so putting a host where a URL belongs would stop the app connecting. */
const cases: [name: string, code: string, expected: Record<string, string>][] = [
  ["a URL", `import { Pool } from "pg"; new Pool({ connectionString: process.env.A });`, { A: "url" }],
  ["a bare URL", `import { Client } from "pg"; new Client(process.env.A);`, { A: "url" }],
  ["separate options", `import { Pool } from "pg"; new Pool({ host: process.env.H, port: Number(process.env.P), user: process.env.U, password: process.env.W, database: process.env.D });`, { D: "database", H: "host", P: "port", U: "user", W: "password" }],
  ["pg defaults", `import { Pool } from "pg"; new Pool();`, { PGDATABASE: "database", PGHOST: "host", PGPASSWORD: "password", PGPORT: "port", PGUSER: "user" }],
  ["a URL put together from parts", "import postgres from 'postgres'; postgres(`postgres://${process.env.DB_USER}:${process.env.DB_PASS}@${process.env.DB_HOST}:${process.env.DB_PORT}/${process.env.DB_NAME}`);", { DB_HOST: "host", DB_NAME: "database", DB_PASS: "password", DB_PORT: "port", DB_USER: "user" }],
  ["a URL taken apart", `import Redis from "ioredis"; const u = new URL(process.env.A!); new Redis({ host: u.hostname, port: Number(u.port) });`, { A: "url" }],
  ["a parsed URL", `import { Pool } from "pg"; import { parse } from "pg-connection-string"; new Pool(parse(process.env.A!));`, { A: "url" }],
  ["port then host", `import Redis from "ioredis"; new Redis(Number(process.env.P), process.env.H!);`, { H: "host", P: "port" }],
  ["a URL then options", `import Redis from "ioredis"; new Redis(process.env.A!, { password: process.env.W });`, { A: "url", W: "password" }],
  ["nested options", `import { createClient } from "redis"; createClient({ socket: { host: process.env.H, port: Number(process.env.P) } });`, { H: "host", P: "port" }],
  ["a file", `import { Pool } from "pg"; import { readFileSync } from "fs"; new Pool({ password: readFileSync(process.env.F!, "utf8") });`, { F: "file" }],
];
for (const [name, code, expected] of cases) test(name, () => expect(scanCode(code).resources[0]!.parts as Record<string, string>).toEqual(expected));
