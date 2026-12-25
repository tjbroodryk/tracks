/**
 * The phase 1 test: a fresh clone with no .env file and nothing installed has to run with one command.
 * It uses real Docker containers and removes only the ones it made.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CLI_NAME, MANIFEST_FILE } from "../src/constants";
import { containerName, projectId } from "../src/local/docker";

const CLI = resolve(import.meta.dir, "../src/cli.ts");
const START_TIMEOUT_MS = 45_000;
const STOP_TIMEOUT_MS = 20_000;

/** Asks the system for an unused port, so that several copies of this test can run at once. */
function freePort(): number {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  listener.stop(true);
  return listener.port;
}

/** Processes still running from a test folder. There should be none, and any there are belong to this test. */
async function leftovers(root: string): Promise<number[]> {
  const lines = (await run(["lsof", "-a", "-d", "cwd", "-Fpn", "-u", String(process.getuid!())])).split("\n");
  let pid = 0;
  return lines.flatMap((line) => {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    return line.startsWith(`n${root}`) ? [pid] : [];
  });
}

interface App {
  name: string;
  files: Record<string, string>;
  databases: string[];
  /** The page has to say this on the first run, and on the second, which shows that the data was kept. */
  says: [first: string, second: string];
}

const apps: App[] = [
  {
    name: "express, postgres, npm",
    databases: ["db"],
    says: ["visits: 1", "visits: 2"],
    files: {
      "package.json": JSON.stringify({ name: "shop", private: true, type: "module", scripts: { dev: "tsx watch src/server.ts" }, dependencies: { express: "5.1.0", pg: "8.16.3" }, devDependencies: { tsx: "4.20.6" } }),
      "src/server.ts": `import express from "express";
import { pool } from "./db.js";
await pool.query("create table if not exists visits (id serial primary key)");
const app = express();
app.get("/", async (_req, res) => {
  await pool.query("insert into visits default values");
  res.send("visits: " + (await pool.query("select count(*)::int as n from visits")).rows[0].n);
});
app.listen(Number(process.env.PORT));`,
      "src/db.ts": `import { Pool } from "pg";
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
export const pool = new Pool({ connectionString: process.env.DATABASE_URL });`,
    },
  },
  {
    name: "hono, redis and a worker, bun workspaces",
    databases: ["cache", "db"],
    says: ["jobs: 1, rows: 1", "jobs: 2, rows: 2"],
    files: {
      "package.json": JSON.stringify({ name: "mono", private: true, packageManager: "bun@1.5.0", workspaces: ["apps/*", "packages/*"] }),
      "packages/shared/package.json": JSON.stringify({ name: "@mono/shared", main: "src/index.ts", dependencies: { ioredis: "5.8.2", postgres: "3.4.7" } }),
      "packages/shared/src/index.ts": `import Redis from "ioredis";
import postgres from "postgres";
export const redis = new Redis({ host: process.env.REDIS_HOST!, port: Number(process.env.REDIS_PORT), maxRetriesPerRequest: null });
export const sql = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME, onnotice: () => {} });`,
      "apps/api/package.json": JSON.stringify({ name: "api", scripts: { dev: "bun --watch src/index.ts" }, dependencies: { hono: "4.10.4", "@mono/shared": "workspace:*" } }),
      "apps/api/src/index.ts": `import { Hono } from "hono";
import { redis, sql } from "@mono/shared";
await sql\`create table if not exists done (id serial primary key)\`;
const app = new Hono();
app.get("/", async (c) => {
  await redis.lpush("jobs", "x");
  await redis.blpop("finished", 20);
  return c.text("jobs: " + (await redis.incr("total")) + ", rows: " + (await sql\`select count(*)::int as n from done\`)[0]!.n);
});
export default { port: process.env.PORT, fetch: app.fetch };`,
      "apps/jobs/package.json": JSON.stringify({ name: "jobs", scripts: { start: "bun src/main.ts" }, dependencies: { bullmq: "5.63.0", "@mono/shared": "workspace:*" } }),
      "apps/jobs/src/main.ts": `import { Worker } from "bullmq";
import { redis, sql } from "@mono/shared";
new Worker("unused", async () => {}, { connection: redis });
const queue = redis.duplicate();
for (;;) {
  await queue.blpop("jobs", 0);
  await sql\`insert into done default values\`;
  await redis.lpush("finished", "x");
}`,
    },
  },
];

const run = async (command: string[]) => {
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
  const [out] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return out.trim();
};
const statusOf = (container: string) => run(["docker", "inspect", "--format", "{{.State.Status}}", container]);
const answers = (port: number) => fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(25_000) }).then((response) => response.text(), () => undefined);

async function check(app: App): Promise<string[]> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `${CLI_NAME}-local-`)));
  const port = freePort();
  const lines: string[] = [];
  const expect = (what: string, ok: boolean, detail = "") => void lines.push(`  ${ok ? "ok  " : "FAIL"} ${what}${ok || !detail ? "" : `: ${detail}`}`);
  try {
    for (const [path, text] of Object.entries(app.files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    for (const [index, wanted] of app.says.entries()) {
      const env: Record<string, string | undefined> = { ...process.env, PORT: String(port) };
      // Nothing from this machine may help the app to start.
      for (const name of Object.keys(env)) if (/^(DATABASE_URL|PG|DB_|REDIS_)/.test(name)) delete env[name];
      // PORT is passed on from the shell, as a developer's own setting would be.
      const begun = performance.now();
      const child = Bun.spawn(["bun", CLI, "dev", root], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      let page: string | undefined;
      while (page === undefined && child.exitCode === null && performance.now() - begun < START_TIMEOUT_MS) {
        page = await answers(port);
        if (page === undefined) await Bun.sleep(100);
      }
      const took = ((performance.now() - begun) / 1000).toFixed(1);
      const running = await Promise.all(app.databases.map((name) => statusOf(containerName(root, name))));
      child.kill("SIGINT");
      const code = await Promise.race([child.exited, Bun.sleep(STOP_TIMEOUT_MS).then(() => (child.kill("SIGKILL"), "none, it never stopped"))]);
      const left = await leftovers(root);
      for (const pid of left) process.kill(pid, "SIGKILL");
      const text = (await output).join("\n");
      const run = index === 0 ? "first run" : "second run";
      expect(`${run} answers "${wanted}" (${took}s)`, page === wanted, `${JSON.stringify(page)}\n${text}`);
      expect(`${run} started ${app.databases.join(" and ")}`, running.every((state) => state === "running"), running.join());
      expect(`${run} stops cleanly`, code === 0, `exit code ${code}\n${text}`);
      expect(`${run} leaves nothing running`, left.length === 0 && (await answers(port)) === undefined);
      const stopped = await Promise.all(app.databases.map((name) => statusOf(containerName(root, name))));
      expect(`${run} stops the databases and keeps them`, stopped.every((state) => state === "exited"), stopped.join());
    }
    const manifest = existsSync(join(root, MANIFEST_FILE)) ? readFileSync(join(root, MANIFEST_FILE), "utf8") : "";
    expect("the manifest is saved with no password in it", manifest.includes('"from"') && !manifest.includes("postgres://") && !manifest.includes('"local"'));
    expect("no .env file was written", !existsSync(join(root, ".env")));
  } finally {
    const label = `label=${CLI_NAME}.project=${projectId(root)}`;
    const mine = (await run(["docker", "ps", "-aq", "--filter", label])).split("\n").filter(Boolean);
    if (mine.length > 0) await run(["docker", "rm", "-f", ...mine]);
    for (const name of app.databases) await run(["docker", "volume", "rm", containerName(root, name)]);
    rmSync(root, { recursive: true, force: true });
  }
  return lines;
}

const results = await Promise.all(apps.map(async (app) => ({ app, lines: await check(app).catch((error: Error) => [`  FAIL ${error.message}`]) })));
for (const { app, lines } of results) console.log(`${app.name}\n${lines.join("\n")}`);
const failed = results.flatMap(({ lines }) => lines).filter((line) => line.startsWith("  FAIL")).length;
console.log(failed === 0 ? "\nPhase 1 test: PASS" : `\nPhase 1 test: FAIL, ${failed} checks`);
// Exits now, because the time limits above would otherwise keep it waiting.
process.exit(failed === 0 ? 0 : 1);
