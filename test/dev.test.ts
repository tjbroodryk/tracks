import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Manifest } from "../src/core/manifest";
import { runPlan } from "../src/local/command";
import { ownValues, serviceEnv } from "../src/local/env";

const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
function project(files: Record<string, string>): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "dev-")));
  dirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}
const pkg = (scripts: object, more: object = {}) => JSON.stringify({ scripts, ...more });

test.each([
  ["the dev script", { "package.json": pkg({ dev: "tsx watch src/index.ts", start: "node dist/index.js" }) }, ["npm", "run", "dev"]],
  ["the lockfile picks the package manager", { "package.json": pkg({ dev: "tsx src/index.ts" }), "pnpm-lock.yaml": "" }, ["pnpm", "run", "dev"]],
  ["a dev script for something else is not used", { "package.json": pkg({ dev: "vite", "dev:api": "tsx src/index.ts" }) }, ["npm", "run", "dev:api"]],
  ["migrate and test scripts are never used", { "package.json": pkg({ "migrate:dev": "tsx src/index.ts", "test:server": "tsx src/index.ts" }) }, undefined],
  ["no script at all", { "package.json": pkg({}) }, undefined],
] as [string, Record<string, string>, string[] | undefined][])("start command: %s", (_, files, expected) => {
  const root = project({ "src/index.ts": "", ...files });
  expect(runPlan(root, "src/index.ts").command).toEqual(expected ?? ["npx", "--yes", "tsx", "watch", join(root, "src/index.ts")]);
});

test("packages are installed at the lockfile, and only when they are missing", () => {
  const files = { "package.json": pkg({}), "bun.lock": "", "apps/api/package.json": pkg({}, { dependencies: { hono: "4" } }), "apps/api/src/index.ts": "" };
  const root = project(files);
  expect(runPlan(root, "apps/api/src/index.ts").install).toEqual({ dir: root, command: ["bun", "install", "--frozen-lockfile"] });
  expect(runPlan(project({ ...files, "node_modules/x": "" }), "apps/api/src/index.ts").install).toBeUndefined();
});

test("a lockfile at the root wins over a packageManager field in the service", () => {
  const root = project({ "package.json": pkg({}), "pnpm-lock.yaml": "", "be/package.json": pkg({}, { packageManager: "pnpm@10.0.0", dependencies: { hono: "4" } }), "be/src/index.ts": "" });
  expect(runPlan(root, "be/src/index.ts").install).toEqual({ dir: root, command: ["pnpm", "install", "--frozen-lockfile"] });
});

const manifest = (mode: "managed" | "external"): Manifest => ({
  version: 1, declined: [], reviewed: [],
  services: { api: { entry: "a.ts", kind: "web", alwaysOn: true, env: { DATABASE_URL: { from: "db.url" }, KEY: { secret: true }, PORT: { port: true } } } },
  resources: { db: { type: "postgres", mode, foundAt: "a.ts:1" } },
});
const outputs = { db: { url: "postgres://local", host: "", port: "", user: "", password: "", database: "" } };
const env = (mode: "managed" | "external", own: Record<string, string>) => serviceEnv(manifest(mode).services.api!, manifest(mode), outputs, own, async () => 4000);

test("a managed database is always the local one, so dev never touches the database in the shell", async () => {
  expect((await env("managed", { DATABASE_URL: "postgres://production", KEY: "k" })).env).toEqual({ DATABASE_URL: "postgres://local", KEY: "k", PORT: "4000" });
});
test("an external database uses the developer's own address, and says so if there is none", async () => {
  expect((await env("external", { DATABASE_URL: "postgres://mine", KEY: "k", PORT: "5000" })).env).toEqual({ DATABASE_URL: "postgres://mine", KEY: "k", PORT: "5000" });
  expect((await env("external", {})).missing).toEqual(["DATABASE_URL", "KEY"]);
});
test("the shell wins over .env files, and the nearest file wins over the root", () => {
  const root = project({ ".env": "A=root\nB=root\nC=root", "api/.env": "B=api\nC=api" });
  expect(ownValues(root, join(root, "api"), { C: "shell" })).toMatchObject({ A: "root", B: "api", C: "shell" });
});
