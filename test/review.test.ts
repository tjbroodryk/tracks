import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { emptyManifest, type Manifest } from "../src/core/manifest";
import { Cancelled, type Prompter } from "../src/guide/prompter";
import { review } from "../src/guide/review";
import { scan } from "../src/scan";

const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function project(files: Record<string, string>): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "review-")));
  dirs.push(dir);
  for (const [path, text] of Object.entries({ "package.json": `{ "scripts": { "start": "tsx src/index.ts" } }`, ...files })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

/** Answers each question in turn: a label to pick, a list of labels to leave ticked, or text to type. */
function answering(...answers: (string | string[])[]) {
  const asked: string[] = [];
  const shown: string[] = [];
  const next = (message: string) => {
    asked.push(message);
    if (answers.length === 0) throw new Error(`Unexpected question: ${message}`);
    return answers.shift()!;
  };
  const ask: Prompter = {
    note: (text) => void shown.push(text),
    info: (text) => void shown.push(text),
    async multiselect(message, options, ticked) {
      const answer = next(message);
      return answer === "all" ? ticked : options.filter((item) => (answer as string[]).some((label) => item.label.includes(label))).map((item) => item.value);
    },
    async select(message, options) {
      const answer = next(message) as string;
      const found = options.find((item) => item.label.startsWith(answer));
      if (!found) throw new Error(`No option "${answer}" in: ${options.map((item) => item.label).join(" | ")}`);
      return found.value;
    },
    async text(message, check) {
      const answer = next(message) as string;
      const problem = check(answer);
      if (problem) throw new Error(problem);
      return answer;
    },
  };
  return { ask, asked, shown, left: answers };
}

const go = (dir: string, ask: Prompter, previous: Manifest = emptyManifest()) => review(dir, previous, scan(dir), (entries) => scan(dir, entries), ask);
const BASE = `import express from "express"; import { Pool } from "pg"; express().listen(process.env.PORT); new Pool({ connectionString: process.env.DATABASE_URL });`;

test("clear findings take one question, and none the second time", async () => {
  const dir = project({ "src/index.ts": BASE });
  const first = answering("all");
  const manifest = await go(dir, first.ask);
  expect(first.asked).toHaveLength(1);
  const second = answering();
  expect(await go(dir, second.ask, manifest)).toEqual(manifest);
  expect(second.asked).toEqual([]);
});

test("a second variable can be linked to the same database, after looking at the code", async () => {
  const dir = project({ "src/index.ts": `${BASE}\nnew Pool({ connectionString: process.env.AUTH_URL });` });
  const { ask, shown } = answering("all", "Show me the code", "The same database as DATABASE_URL");
  const manifest = await go(dir, ask);
  expect(shown.join()).toContain(">    2  new Pool({ connectionString: process.env.AUTH_URL });");
  expect(Object.keys(manifest.resources)).toEqual(["db"]);
  expect(manifest.services.web!.env.AUTH_URL).toEqual({ from: "db.url" });
  expect(await go(dir, answering().ask, manifest)).toEqual(manifest);
});

test("what was unticked is left out and not asked about again", async () => {
  const dir = project({ "src/index.ts": BASE });
  const manifest = await go(dir, answering(["web service"]).ask);
  expect(manifest.resources).toEqual({});
  await go(dir, answering().ask, manifest);
});

test("a gap is shown once, and the missing database can be added by hand", async () => {
  const dir = project({ "src/index.ts": `import express from "express"; express().listen(3000); import("./" + process.argv[2]);` });
  const first = answering("all", "Add a database", "redis", "QUEUE_HOST, QUEUE_PORT", "No, that is everything");
  const manifest = await go(dir, first.ask);
  expect(first.shown[0]).toContain("loads a module by a name worked out while the app runs");
  expect(manifest.services.web!.env).toEqual({ QUEUE_HOST: { from: "cache.host", byHand: true }, QUEUE_PORT: { from: "cache.port", byHand: true } });
  expect(await go(dir, answering().ask, manifest)).toEqual(manifest);
});

test("a service added by hand is read, so its database is found too", async () => {
  const dir = project({ "package.json": "{}", "jobs/sync.ts": `import { Pool } from "pg"; new Pool({ connectionString: process.env.SYNC_DB });` });
  const manifest = await go(dir, answering("Add a service", "jobs/sync.ts", "A worker", "all", "No, that is everything").ask);
  expect(manifest.services.jobs).toMatchObject({ entry: "jobs/sync.ts", kind: "worker", env: { SYNC_DB: { from: "db.url" } } });
  expect(await review(dir, manifest, scan(dir, ["jobs/sync.ts"]), (entries) => scan(dir, entries), answering().ask)).toEqual(manifest);
});

test("a value typed in place of a variable name is refused", async () => {
  const dir = project({ "package.json": "{}" });
  expect(go(dir, answering("Add a database", "postgres", "postgres://me:hunter2@host/db").ask)).rejects.toThrow("Never a value");
});

test("backing out throws, so nothing is saved", async () => {
  const dir = project({ "src/index.ts": BASE });
  const ask = { ...answering().ask, multiselect: () => Promise.reject(new Cancelled()) };
  expect(go(dir, ask)).rejects.toBeInstanceOf(Cancelled);
});

test("a variable the code starts without is asked about once, and the answer is kept", async () => {
  const dir = project({ "src/index.ts": `${BASE}\nexport const check = (given: string) => given === process.env.HOOK_SECRET; fetch("x", { body: process.env.NOTE });` });
  const first = answering("all", ["HOOK_SECRET"]);
  const manifest = await go(dir, first.ask);
  expect(first.asked[1]).toContain("Which must have a value once deployed?");
  expect(manifest.services.web!.env).toMatchObject({ HOOK_SECRET: { secret: true }, NOTE: { optional: true } });
  expect(await go(dir, answering().ask, manifest)).toEqual(manifest);
});
