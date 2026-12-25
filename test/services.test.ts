import { describe, expect, test } from "bun:test";
import { scanCode, scanFiles, services } from "./helpers";

const EXPRESS = `import express from "express"; const app = express();`;
const HONO = `import { Hono } from "hono"; const app = new Hono();`;

describe("must match", () => {
  const cases: [name: string, code: string, expected: string][] = [
    ["express", `${EXPRESS} app.listen(process.env.PORT);`, "express PORT"],
    ["express with a fallback port", `${EXPRESS} const port = Number(process.env.PORT) || 3000; app.listen(port, () => {});`, "express PORT"],
    ["express with a fixed port", `${EXPRESS} app.listen(3000);`, "express"],
    ["express by require", `const express = require("express"); const app = express(); app.listen(process.env.PORT);`, "express PORT"],
    ["express in http.createServer", `import http from "node:http"; ${EXPRESS} http.createServer(app).listen(process.env.PORT);`, "express PORT"],
    ["express in a named server", `import { createServer } from "http"; ${EXPRESS} const server = createServer(app); server.listen({ port: process.env.PORT });`, "express PORT"],
    ["express added as a request listener", `import { createServer } from "http"; ${EXPRESS} const server = createServer(); server.on("request", app); server.listen(process.env.PORT);`, "express PORT"],
    ["express built by a function", `import express from "express"; function make() { const app = express(); return app; } make().listen(process.env.PORT);`, "express PORT"],
    ["express in a class", `import express from "express"; class Server { app = express(); start() { this.app.listen(process.env.PORT); } } new Server().start();`, "express PORT"],
    ["hono on node", `import { serve } from "@hono/node-server"; ${HONO} serve({ fetch: app.fetch, port: Number(process.env.PORT) });`, "hono PORT"],
    ["hono passed whole", `import { serve } from "@hono/node-server"; ${HONO} serve(app);`, "hono"],
    ["hono on Bun", `${HONO} Bun.serve({ port: process.env.PORT, fetch: app.fetch });`, "hono PORT"],
    ["hono on Bun through a function", `${HONO} Bun.serve({ port: process.env.PORT, fetch: (req) => app.fetch(req) });`, "hono PORT"],
    ["hono on globalThis.Bun", `${HONO} const bun = (globalThis as any).Bun; if (bun?.serve) bun.serve({ port: process.env.PORT, fetch: app.fetch });`, "hono PORT"],
    ["hono as the default export", `${HONO} export default app;`, "hono"],
    ["hono as a default export with a port", `${HONO} export default { port: process.env.PORT, fetch: app.fetch };`, "hono PORT"],
    ["hono built by chaining", `import { Hono } from "hono"; const app = new Hono().basePath("/api").get("/", (c) => c.text("")); export default app;`, "hono"],
  ];
  for (const [name, code, expected] of cases) test(name, () => expect(services(scanCode(code))).toEqual([`web src/index.ts ${expected}`]));
});

describe("must not match", () => {
  const cases: [name: string, code: string][] = [
    ["an express app that never listens", EXPRESS],
    ["another object with a listen method", `import { Bus } from "bus"; new Bus().listen(process.env.PORT);`],
    ["a plain http server", `import http from "http"; http.createServer((req, res) => res.end()).listen(process.env.PORT);`],
    ["a server for another framework", `import fastify from "fastify"; fastify().listen({ port: 3000 });`],
    ["Bun.serve without hono", `Bun.serve({ fetch: () => new Response("") });`],
    ["an exported object that is not an app", `export default { fetch: () => new Response("") };`],
  ];
  for (const [name, code] of cases) test(name, () => expect(services(scanCode(code))).toEqual([]));
});

const WORKER = `import { Worker } from "bullmq"; new Worker("q", async () => {}, { connection: { host: process.env.RH } });`;
const SERVER = `${EXPRESS} app.listen(process.env.PORT);`;

test("a queue consumer on its own is a worker", () => expect(services(scanCode(WORKER))).toEqual(["worker src/index.ts bullmq"]));
test("a queue consumer inside a web service is not a second service", () => expect(services(scanCode(WORKER + SERVER))).toEqual(["web src/index.ts express PORT"]));
test("a process that only adds jobs is not a worker", () => expect(services(scanCode(`import { Queue } from "bullmq"; new Queue("q").add("a", {});`))).toEqual([]));
test("an app set up for Cloudflare Workers is a question", () => {
  const result = scanFiles({ "src/index.ts": `${HONO} export default app;`, "wrangler.toml": "" });
  expect(result.services[0]).toMatchObject({ confidence: "medium", question: expect.stringContaining("Cloudflare") });
});

describe("finding the entry file", () => {
  const start = (scripts: Record<string, string>, extra: Record<string, string> = {}) => ({ "package.json": JSON.stringify({ scripts }), ...extra });
  const cases: [name: string, files: Record<string, string>, entries: string[]][] = [
    ["built file", start({ start: "node dist/server.js" }, { "src/server.ts": SERVER }), ["src/server.ts"]],
    ["built file that keeps the src folder", start({ start: "node dist/src/server.js" }, { "src/server.ts": SERVER }), ["src/server.ts"]],
    ["bundled file with another name", start({ build: "esbuild server/main.ts --outfile=dist/index.js", start: "node dist/index.js" }, { "server/main.ts": SERVER }), ["server/main.ts"]],
    ["variables and flags", start({ start: "NODE_ENV=production node --enable-source-maps -r dotenv/config dist/server" }, { "src/server.ts": SERVER }), ["src/server.ts"]],
    ["a script that calls a script", start({ start: "npm run start:prod", "start:prod": "node dist/server" }, { "src/server.ts": SERVER }), ["src/server.ts"]],
    ["dev when there is no start", start({ dev: "tsx watch --clear-screen=false src/server.ts" }, { "src/server.ts": SERVER }), ["src/server.ts"]],
    ["start and worker", start({ start: "node dist/server.js", "start:worker": "node dist/worker.js" }, { "src/server.ts": SERVER, "src/worker.ts": WORKER }), ["src/server.ts", "src/worker.ts"]],
    ["concurrently", start({ dev: `concurrently "tsx src/server.ts" "tsx src/worker.ts"` }, { "src/server.ts": SERVER, "src/worker.ts": WORKER }), ["src/server.ts", "src/worker.ts"]],
    ["Dockerfile", { "package.json": "{}", Dockerfile: `FROM node\nCMD ["node", "dist/server.js"]`, "src/server.ts": SERVER, "src/worker.ts": WORKER }, ["src/server.ts"]],
    ["Dockerfile that copies a workspace build", { "package.json": "{}", "Dockerfile.api": `FROM node AS build\nWORKDIR /repo\nFROM node\nWORKDIR /app\nCOPY --from=build /repo/apps/api/dist ./dist\nCMD ["node", "./dist/main.js"]`, "apps/api/package.json": `{ "scripts": { "build": "vite build" } }`, "apps/api/vite.config.ts": `export default { build: { ssr: true, rollupOptions: { input: { main: "src/index.ts" } } } };`, "apps/api/src/index.ts": SERVER }, ["apps/api/src/index.ts"]],
    ["nodemon config", { "package.json": `{ "scripts": { "dev": "nodemon" } }`, "nodemon.json": `{ "exec": "node --import tsx -r dotenv/config lib/app.ts" }`, "lib/app.ts": SERVER }, ["lib/app.ts"]],
    ["development variant of a production command", start({ start: "node dist/server.js", "dev:backend": `tsc-watch --onSuccess "node dist/server-dev.js"` }, { "src/server.ts": SERVER, "src/server-dev.ts": SERVER }), ["src/server.ts"]],
    ["development command differs from production", start({ start: "node dist/server.js", dev: "tsx src/mock.ts" }, { "src/server.ts": SERVER, "src/mock.ts": WORKER }), ["src/server.ts"]],
  ];
  for (const [name, files, entries] of cases) test(name, () => expect(scanFiles(files).services.map((item) => item.entry).sort()).toEqual(entries));
});

test("an express app whose listen call cannot be connected to it is a question", () => {
  const result = scanCode(`import { pick } from "./servers"; ${EXPRESS} const server = pick[process.env.KIND!](app); server.listen(process.env.PORT);`);
  expect(result.services).toMatchObject([{ confidence: "medium", portEnvs: ["PORT"] }]);
});

test("a module chosen while the app runs is a warning", () => {
  expect(scanCode(`const role = process.argv[2]; import("./roles/" + role);`).warnings.join()).toContain("src/index.ts loads a module by a name");
});
