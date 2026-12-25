import { expect, test } from "bun:test";
import { emptyManifest, parseManifest, type Manifest } from "../src/core/manifest";
import { connect, makePlan } from "../src/plan";

const base = (): Manifest => ({
  ...emptyManifest(), name: "shop", target: "gcp", gcp: { project: "my-project" },
  services: {
    api: { entry: "src/main.ts", kind: "web", alwaysOn: true, env: { PORT: { port: true }, DATABASE_URL: { from: "db.url" }, REDIS_URL: { from: "cache.url" }, STRIPE_SECRET: { secret: true } } },
    jobs: { entry: "src/jobs.ts", kind: "worker", alwaysOn: true, env: { DB_HOST: { from: "db.host" }, DB_PASSWORD: { from: "db.password" } } },
  },
  resources: { db: { type: "postgres", mode: "managed", foundAt: "a.ts:1" }, cache: { type: "redis", mode: "managed", foundAt: "a.ts:2" } },
});
const connected = () => connect(base(), "cache", "production", { url: "REDIS_URL" });
const plan = (manifest: Manifest, environment = "production") => makePlan("/nowhere/shop", manifest, environment).plan;
const config = (manifest: Manifest) => JSON.parse(Object.values(plan(manifest).files)[0]!);

test("Redis cannot be created on Google Cloud, so the plan stops and names the fix", () => {
  const { problems, files } = plan(base());
  expect(problems).toEqual([expect.stringContaining("connect cache --env production")]);
  expect(files).toEqual({});
});

test("once connected, the plan is complete and leaves the user's Redis alone", () => {
  const result = plan(connected());
  expect(result.problems).toEqual([]);
  expect(result.secrets.sort()).toEqual(["REDIS_URL", "STRIPE_SECRET"]);
  expect(Object.keys(config(connected()).resource).filter((type) => type.includes("redis"))).toEqual([]);
});

test("connecting in production leaves development on Docker", () => {
  const { cache } = connected().resources;
  expect(cache).toMatchObject({ mode: "managed", environments: { production: { mode: "external", url: { secret: "REDIS_URL" } } } });
  expect(plan(connected(), "staging").problems).toHaveLength(1);
});

test("databases are protected from deletion and closed to outside networks", () => {
  const db = config(connected()).resource.google_sql_database_instance.db;
  expect(db).toMatchObject({ deletion_protection: true, lifecycle: { prevent_destroy: true }, settings: { deletion_protection_enabled: true } });
  expect(db.settings.ip_configuration).not.toHaveProperty("authorized_networks");
});

test("an orphaned database stays in the config, because leaving it out would delete it", () => {
  const manifest = connected();
  manifest.resources.db!.orphaned = true;
  for (const service of Object.values(manifest.services)) for (const [name, source] of Object.entries(service.env)) if ("from" in source && source.from.startsWith("db.")) delete service.env[name];
  expect(config(manifest).resource.google_sql_database_instance.db.deletion_protection).toBe(true);
  expect(plan(manifest).lines).toContainEqual(expect.objectContaining({ action: "keep", what: `postgres "db"` }));
});

test("only the web service is public, and each service reads only its own secrets", () => {
  const { resource } = config(connected());
  expect(Object.keys(resource.google_cloud_run_v2_service_iam_member)).toEqual(["api_public"]);
  expect(Object.keys(resource.google_secret_manager_secret_iam_member).sort()).toEqual(["api_REDIS_URL", "api_STRIPE_SECRET", "api_db_url", "jobs_db_password"]);
});

test("passwords reach a service only as secrets, never as plain settings", () => {
  const { resource } = config(connected());
  const containers = [resource.google_cloud_run_v2_service.api, resource.google_cloud_run_v2_worker_pool.jobs].map((item) => item.template.containers);
  for (const { env } of containers) for (const item of env) expect(item.value ?? "").not.toContain("random_password");
  expect(containers[1].env).toContainEqual({ name: "DB_HOST", value: "/cloudsql/${google_sql_database_instance.db.connection_name}" });
});

test("a secret the user supplies has a holder but no value in the config", () => {
  const { resource } = config(connected());
  expect(resource.google_secret_manager_secret).toHaveProperty("STRIPE_SECRET");
  expect(Object.keys(resource.google_secret_manager_secret_version).sort()).toEqual(["db_password", "db_url"]);
});

test("Cloud Run sets PORT itself, so the config does not", () => {
  const { api } = config(connected()).resource.google_cloud_run_v2_service;
  expect(api.template.containers.env.map((item: { name: string }) => item.name)).not.toContain("PORT");
  expect(api.template.scaling.min_instance_count).toBe(1);
});

test("a private network is joined", () => {
  const manifest = connected();
  manifest.resources.cache!.environments!.production!.network = { vpc: "default", subnet: "apps" };
  expect(config(manifest).resource.google_cloud_run_v2_service.api.template.vpc_access.network_interfaces).toEqual({ network: "default", subnetwork: "apps" });
});

test("a missing project, target or resource is explained", () => {
  expect(plan({ ...connected(), gcp: {} }).problems.join()).toContain("No Google Cloud project");
  expect(() => plan({ ...connected(), target: undefined })).toThrow("No target is set");
  expect(() => connect(base(), "nope", "production", {})).toThrow("There is: db, cache");
});

test("connect asks for every part the app reads, and refuses values", () => {
  expect(() => connect(base(), "db", "production", { url: "DB_URL" })).toThrow("--host NAME --password NAME");
  expect(() => connect(base(), "cache", "production", { url: "redis://:hunter2@host" })).toThrow("Never put a value here");
});

test("a value written into an environment by hand is refused without repeating it", () => {
  const manifest = connected() as any;
  manifest.resources.cache.environments.production.url = "redis://:hunter2@host";
  const result = parseManifest(JSON.stringify(manifest));
  expect(JSON.stringify(result)).toContain("Never put a value here");
  expect(JSON.stringify(result)).not.toContain("hunter2");
});
