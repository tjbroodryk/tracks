import { expect, test } from "bun:test";
import { emptyManifest, parseManifest, resourceKey, serviceKey, updateManifest, type Answer, type Manifest } from "../src/core/manifest";
import type { ScanResult } from "../src/scanner/types";
import { scanCode } from "./helpers";

const WEB = `import express from "express"; import { Pool } from "pg"; express().listen(process.env.PORT);`;
const app = (extra = "") => scanCode(WEB + extra);
const DB = `new Pool({ connectionString: process.env.DATABASE_URL });`;
const everything = (scan: ScanResult) => new Map<string, Answer>([...scan.services.map(serviceKey), ...scan.resources.map(resourceKey)].map((key) => [key, "yes"]));
const update = (previous: Manifest, scan: ScanResult) => updateManifest(previous, scan, everything(scan));

test("a first scan", () => {
  expect(update(emptyManifest(), app(DB))).toEqual({
    version: 1,
    services: { web: { entry: "src/index.ts", kind: "web", alwaysOn: true, env: { PORT: { port: true }, DATABASE_URL: { from: "db.url" } } } },
    resources: { db: { type: "postgres", mode: "managed", foundAt: "src/index.ts:1" } },
    declined: [],
    reviewed: [],
  });
});

test("a second scan of the same code changes nothing", () => {
  const first = update(emptyManifest(), app(DB));
  expect(update(first, app(DB))).toEqual(first);
});

test("removing the code orphans the database and keeps it", () => {
  const after = update(update(emptyManifest(), app(DB)), app());
  expect(after.resources).toEqual({ db: { type: "postgres", mode: "managed", foundAt: "src/index.ts:1", orphaned: true, wasIn: ["DATABASE_URL"] } });
});

test("bringing the code back does not attach it to a different database without saying so", () => {
  const orphaned = update(update(emptyManifest(), app(DB)), app());
  const back = update(orphaned, app(`new Pool({ connectionString: process.env.OTHER_URL });`));
  expect(back.resources.db!.orphaned).toBe(true);
  expect(back.services.web!.env.OTHER_URL).toEqual({ from: "db2.url" });
});

test("names and modes the user set are kept", () => {
  const first = update(emptyManifest(), app(DB));
  const edited: Manifest = { ...first, resources: { orders: { ...first.resources.db!, mode: "external" } }, services: { shop: { ...first.services.web!, env: { ...first.services.web!.env, DATABASE_URL: { from: "orders.url" } } } } };
  const after = update(edited, app(DB));
  expect(Object.keys(after.resources)).toEqual(["orders"]);
  expect(after.resources.orders!.mode).toBe("external");
  expect(Object.keys(after.services)).toEqual(["shop"]);
});

test("a finding the user turned down is remembered and left out", () => {
  const scan = app(DB);
  const after = updateManifest(emptyManifest(), scan, everything(scan).set("postgres DATABASE_URL", "no"));
  expect(after.resources).toEqual({});
  expect(after.declined).toEqual(["postgres DATABASE_URL"]);
});

test("a resource added by hand survives the next scan", () => {
  const scan = app();
  const first = updateManifest(emptyManifest(), scan, everything(scan), { resources: [{ type: "redis", envs: { CACHE: "url" }, usedBy: ["src/index.ts"] }] });
  expect(first.services.web!.env.CACHE).toEqual({ from: "cache.url", byHand: true });
  expect(update(first, app())).toEqual(first);
});

test("bringing the same code back reattaches it to its old data", () => {
  const first = update(emptyManifest(), app(DB));
  expect(update(update(first, app()), app(DB))).toEqual(first);
});

test.each([["no service was found", []], ["the user turned the service down", ["web src/index.ts"]]])("a database keeps its name on the next scan when %s", (_, turnedDown) => {
  const found = app(DB);
  const scan = turnedDown.length > 0 ? found : { ...found, services: [] };
  const answers = () => new Map([...everything(scan), ...turnedDown.map((key): [string, Answer] => [key, "no"])]);
  const first = updateManifest(emptyManifest(), scan, answers());
  expect(updateManifest(first, scan, answers())).toEqual(first);
  expect(Object.keys(first.resources)).toEqual(["db"]);
});

test("a database found before its service stays the same one when the service appears", () => {
  const found = app(DB);
  const first = updateManifest(emptyManifest(), { ...found, services: [] }, everything(found));
  const after = update(first, found);
  expect(Object.keys(after.resources)).toEqual(["db"]);
  expect(after.resources.db).not.toHaveProperty("wasIn");
  expect(after.services.web!.env.DATABASE_URL).toEqual({ from: "db.url" });
});

test("two variables for one database share it, and still do after another scan", () => {
  const scan = app(DB + `new Pool({ connectionString: process.env.AUTH_URL });`);
  const first = updateManifest(emptyManifest(), scan, everything(scan).set("postgres AUTH_URL", { sameAs: "postgres DATABASE_URL" }));
  expect(Object.keys(first.resources)).toEqual(["db"]);
  expect(first.services.web!.env.AUTH_URL).toEqual({ from: "db.url" });
  expect(update(first, scan)).toEqual(first);
});

test("extra settings written into the manifest survive a scan", () => {
  const first = update(emptyManifest(), app(DB)) as any;
  first.resources.db.environments = { production: { mode: "external" } };
  first.services.web.public = ["POST /hook"];
  first.targets = { web: "gcp" };
  expect(update(first, app(DB)) as any).toEqual(first);
});

test("a service added by hand is never orphaned by a scan", () => {
  const scan = app();
  const first = updateManifest(emptyManifest(), scan, everything(scan), { services: [{ entry: "jobs/nightly.ts", kind: "worker" }] });
  expect(first.services.jobs).toMatchObject({ entry: "jobs/nightly.ts", byHand: true });
  expect(update(first, app())).toEqual(first);
});

test("a database whose address was not traced is linked by the variable the user gives", () => {
  const scan = app(`new Pool({ connectionString: lookUp() }); declare function lookUp(): string;`);
  const after = updateManifest(emptyManifest(), scan, everything(scan), { resources: [{ type: "postgres", envs: { DB: "url" }, usedBy: ["src/index.ts"] }] });
  expect(Object.keys(after.resources)).toEqual(["db"]);
  expect(after.services.web!.env.DB).toEqual({ from: "db.url", byHand: true });
});

test("the written manifest reads back the same", () => {
  const manifest = update(emptyManifest(), app(DB));
  expect(parseManifest(JSON.stringify(manifest))).toEqual({ manifest });
});

test.each([
  ["{", "not valid JSON"],
  [`{"version":2,"services":{},"resources":{}}`, "version should be 1"],
  [`{"version":1,"services":{},"resources":{"q":{"type":"kafka","mode":"managed"}}}`, "which no plugin provides"],
  [`{"version":1,"resources":{},"services":{"a":{"entry":"a.ts","kind":"web","env":{"X":{"from":"db.url"}}}}}`, `"db", which is not in resources`],
  [`{"version":1,"resources":{},"services":{"a":{"entry":"a.ts","kind":"web","env":{"X":"hunter2"}}}}`, "Never put a value here"],
])("a bad manifest is explained: %s", (text, message) => {
  const result = parseManifest(text);
  expect("problems" in result && result.problems.join(" ")).toContain(message);
  expect(JSON.stringify(result)).not.toContain("hunter2");
});
