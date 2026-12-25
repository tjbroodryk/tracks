import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { emptyManifest, type Manifest } from "../src/core/manifest";
import { connect, makePlan } from "../src/plan";
import { productionPlan } from "../src/providers/production";

const made: string[] = [];
afterAll(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
function project(files: Record<string, string | object>): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "railway-")));
  made.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), typeof text === "string" ? text : JSON.stringify(text));
  }
  return dir;
}
const app = () => project({
  "package.json": { scripts: { build: "nest build", "start:dev": "nest start --watch", "start:prod": "node dist/main", jobs: "node dist/jobs.js" } },
  "package-lock.json": "{}", "src/main.ts": "", "src/jobs.ts": "",
});
const base = (): Manifest => ({
  ...emptyManifest(), name: "shop", target: "railway",
  services: {
    api: { entry: "src/main.ts", kind: "web", alwaysOn: true, env: { PORT: { port: true }, DATABASE_URL: { from: "db.url" }, REDIS_URL: { from: "cache.url" }, STRIPE_SECRET: { secret: true } } },
    jobs: { entry: "src/jobs.ts", kind: "worker", alwaysOn: true, env: { DB_HOST: { from: "db.host" }, DB_PASSWORD: { from: "db.password" } } },
  },
  resources: { db: { type: "postgres", mode: "managed", foundAt: "a.ts:1" }, cache: { type: "redis", mode: "managed", foundAt: "a.ts:2" } },
});
const plan = (manifest: Manifest, root = app()) => makePlan(root, manifest, "production").plan;
const file = (manifest: Manifest, root?: string) => plan(manifest, root).files["production/railway.ts"]!;

test("changing only the target moves the app from Google Cloud to Railway, Redis included", () => {
  const result = plan(base());
  expect(result.problems).toEqual([]);
  expect(result.lines.filter((line) => line.action === "create").map((line) => line.what)).toEqual([`postgres "db"`, `redis "cache"`, `web "api"`, `worker "jobs"`, "secrets"]);
});

test("services get the private address of their databases, by reference", () => {
  const text = file(base());
  for (const line of ["DATABASE_URL: db_.env.DATABASE_URL", "REDIS_URL: cache_.env.REDIS_URL", "DB_HOST: db_.env.PGHOST", "DB_PASSWORD: db_.env.PGPASSWORD"]) expect(text).toContain(line);
  expect(text).not.toContain("PUBLIC");
});

test("a secret is named but never given a value", () => {
  expect(plan(base()).secrets).toEqual(["STRIPE_SECRET"]);
  expect(file(base())).toContain("STRIPE_SECRET: preserve()");
});

test("an orphaned database stays in the file, because leaving it out would delete it", () => {
  const manifest = base();
  manifest.resources.db!.orphaned = true;
  manifest.services.jobs!.env = {};
  delete manifest.services.api!.env.DATABASE_URL;
  expect(file(manifest)).toMatch(/postgres\("db"\)[\s\S]*resources: \[db_,/);
  expect(plan(manifest).lines).toContainEqual(expect.objectContaining({ action: "keep", what: `postgres "db"` }));
});

test("the file has a named owner, so it cannot delete what someone added by hand", () => {
  expect(file(base())).toContain(`export const partial = "tracks"`);
});

test("a Redis you supply is not created", () => {
  const manifest = connect(base(), "cache", "production", { url: "MY_REDIS" });
  expect(file(manifest)).not.toContain("redis(");
  expect(plan(manifest).secrets).toContain("MY_REDIS");
  manifest.resources.cache!.environments!.production!.network = { vpc: "default" };
  expect(plan(manifest).problems.join()).toContain("which Railway cannot join");
});

test("a port read from another variable is given to both", () => {
  const manifest = base();
  manifest.services.api!.env = { APP_PORT: { port: true } };
  expect(file(manifest)).toContain(`APP_PORT: "8080",\n      PORT: "8080"`);
});

test("each service is started by its own script, never a development one", () => {
  const root = app();
  expect(productionPlan(root, "src/main.ts")).toEqual({ folder: "", build: "npm run build", start: "npm run start:prod" });
  expect(productionPlan(root, "src/jobs.ts").start).toBe("npm run jobs");
});

test("the start script is found behind `node .` and dotenv", () => {
  const start = (script: string) => productionPlan(project({ "package.json": { main: "dist/main.js", scripts: { start: script } }, "src/main.ts": "" }), "src/main.ts").start;
  expect(start("node .")).toBe("npm run start");
  expect(start("dotenv -e .env.production -- node ./dist/main.js")).toBe("npm run start");
  expect(start("dotenv -e .env.development -- tsx --watch src/main.ts")).toBeUndefined();
});

test("a service with no way to start in production stops the plan", () => {
  const root = project({ "package.json": { scripts: { dev: "tsx watch src/main.ts", start: "npm run dev", serve: "nodemon src/jobs.ts" } }, "src/main.ts": "", "src/jobs.ts": "" });
  expect(plan(base(), root).problems).toHaveLength(2);
  expect(plan(base(), root).files).toEqual({});
});

test("a workspace is built from its root and started in its folder", () => {
  const root = project({
    "package.json": { workspaces: ["apps/*"], scripts: { build: "turbo build" } }, "pnpm-lock.yaml": "",
    "apps/api/package.json": { scripts: { build: "tsc", start: "node dist/index.js" } }, "apps/api/src/index.ts": "",
  });
  expect(productionPlan(root, "apps/api/src/index.ts")).toEqual({ folder: "", build: "pnpm run build", start: "pnpm --dir apps/api run start" });
});

test("a folder with its own lockfile is deployed on its own", () => {
  const root = project({ "server/package.json": { scripts: { start: "node dist/index.js" } }, "server/package-lock.json": "{}", "server/src/index.ts": "" });
  expect(productionPlan(root, "server/src/index.ts")).toEqual({ folder: "server", start: "npm run start" });
});

test("a Dockerfile keeps its own start command unless two services share it", () => {
  const root = app();
  writeFileSync(join(root, "Dockerfile"), "FROM node");
  expect(file(base(), root)).toContain(`start: "npm run jobs"`);
  const { jobs: _, ...services } = base().services;
  const alone = file({ ...base(), services }, root);
  expect(alone).toContain(`dockerfilePath: "Dockerfile"`);
  expect(alone).not.toContain("start:");
});

test("names that clash are caught, and odd ones stay valid code", () => {
  const manifest = base();
  manifest.services = { db: manifest.services.api! };
  expect(plan(manifest).problems.join()).toContain(`both called "db"`);
  const odd = base();
  odd.name = `a"; process.exit(); "`;
  odd.services = { "mail-jobs": odd.services.jobs!, mail_jobs: odd.services.jobs!, new: odd.services.api! };
  expect(() => new Bun.Transpiler({ loader: "ts" }).transformSync(file(odd))).not.toThrow();
  expect(file(odd)).toContain("[db_, cache_, mail_jobs_, mail_jobs_2, new_]");
});

test("a bucket is made by Railway, and an orphaned one stays in the file", () => {
  const manifest = base();
  manifest.resources.files = { type: "s3", mode: "managed", foundAt: "a.ts:3" };
  Object.assign(manifest.services.api!.env, { S3_BUCKET: { from: "files.bucket" }, S3_ENDPOINT: { from: "files.endpoint" }, S3_KEY: { from: "files.accessKey" }, S3_SECRET: { from: "files.secretKey" } });
  const text = file(manifest);
  for (const line of [`files_ = bucket("files", { region: "ams" })`, `S3_BUCKET: ref(files_, "BUCKET")`, `S3_SECRET: ref(files_, "SECRET_ACCESS_KEY")`]) expect(text).toContain(line);
  manifest.railway = { region: "paris" };
  expect(plan(manifest).problems.join()).toContain("not a Railway bucket region");
  const orphaned = base();
  orphaned.resources.files = { type: "s3", mode: "managed", foundAt: "a.ts:3", orphaned: true };
  expect(file(orphaned)).toMatch(/bucket\("files", [^)]*\)[\s\S]*resources: \[.*files_/);
});

test("a variable the code starts without is not set, and the plan says so", () => {
  const manifest = base();
  manifest.services.api!.env.WEBHOOK_SECRET = { optional: true };
  expect(plan(manifest).warnings.join()).toContain("api starts without WEBHOOK_SECRET, so it will have no value");
  expect(file(manifest)).not.toContain("WEBHOOK_SECRET");
  manifest.services.api!.env.WEBHOOK_SECRET = { secret: true };
  expect(file(manifest)).toContain("WEBHOOK_SECRET: preserve()");
});

test("a migration runs before each version, and is only ever one the user chose", () => {
  const root = project({ "package.json": { scripts: { build: "tsc", start: "node dist/main.js", jobs: "node dist/jobs.js", "db:migrate": "x", "db:migrate:generate": "x" } }, "package-lock.json": "{}", "src/main.ts": "", "src/jobs.ts": "" });
  expect(file(base(), root)).not.toContain("preDeploy");
  expect(plan(base(), root).warnings.join()).toContain(`runs "db:migrate" in the root.`);
  const manifest = base();
  manifest.services.api!.migrate = "npm run db:migrate";
  expect(file(manifest, root)).toContain(`preDeploy: "npm run db:migrate"`);
});

test("a service's own address is filled in by Railway, and only for a web service", () => {
  const manifest = base();
  manifest.services.api!.env.APP_URL = { publicUrl: true };
  expect(file(manifest)).toContain('APP_URL: "https://${{RAILWAY_PUBLIC_DOMAIN}}"');
  expect(plan(manifest).secrets).not.toContain("APP_URL");
  manifest.services.jobs!.env.APP_URL = { publicUrl: true };
  expect(plan(manifest).problems.join()).toContain("no public address");
});
