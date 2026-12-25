import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { emptyManifest, type Manifest } from "../src/core/manifest";
import { deployToRailway, readValues, type DeployOptions, type Railway } from "../src/deploy/railway";

const made: string[] = [];
afterAll(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const manifest = (): Manifest => ({
  ...emptyManifest(), name: "shop", target: "railway", railway: { project: "p1" },
  services: { web: { entry: "src/main.ts", kind: "web", alwaysOn: true, migrate: "npm run migrate", env: { PORT: { port: true }, DATABASE_URL: { from: "db.url" }, APP_URL: { publicUrl: true }, KEY: { secret: true } } } },
  resources: { db: { type: "postgres", mode: "managed", foundAt: "a.ts:1" } },
});
function repo(content = manifest()): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "deploy-")));
  made.push(dir);
  const files = { "package.json": `{ "scripts": { "start": "node dist/main.js", "migrate": "x" } }`, "package-lock.json": "{}", "src/main.ts": "committed", ".gitignore": ".env\n.tracks\n", "infra.json": JSON.stringify(content) };
  for (const [path, text] of Object.entries(files)) mkdirSync(dirname(join(dir, path)), { recursive: true }), writeFileSync(join(dir, path), text);
  const git = (...args: string[]) => expect(Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]).exitCode).toBe(0);
  git("init", "-q"), git("add", "."), git("commit", "-qm", "x");
  return dir;
}

/** Behaves like Railway's CLI and records every call. */
function pretend({ changes = [{ summary: "Create service web", severity: "safe", kind: "resource.create" }], result = "SUCCESS", stores = true, already = {} as Record<string, string> } = {}) {
  const calls: string[] = [];
  const variables: Record<string, string> = { ...already };
  let exists = Object.keys(already).length > 0;
  let domain: string | undefined;
  let checks = 0;
  let linked: string | undefined;
  const sent: Record<string, string> = {};
  const railway: Railway = async (args, stdin, folder) => {
    calls.push(args.join(" "));
    const ok = (value: unknown) => ({ code: 0, out: JSON.stringify(value), err: "" });
    switch (args.slice(0, 2).join(" ")) {
      case "config plan": return ok({ ok: true, diagnostics: [], changeSet: { changes }, currentEnvironment: { projectId: "p1", projectName: "shop", environmentId: "e1" } });
      case "config apply": if (args.includes("--source-tree")) return { code: 1, out: "", err: "--source-tree is only valid with `railway config plan`." };
        if (!existsSync(join(folder!, ".railway/railway.ts"))) return { code: 1, out: "", err: "Could not pin .railway/" };
        if (linked !== folder) return { code: 1, out: "", err: "Project not found" };
        exists = true; return ok({ ok: true });
      case "service list": return ok(exists ? [{ name: "web" }] : []);
      case "variable list": return ok(variables);
      case "variable set": variables[args[2]!] = stores ? stdin! : "changed"; return ok({});
      case "domain list": return ok({ domains: domain ? [{ domain }] : [] });
      case "domain --service": domain = "web.example.app"; return ok({ domain: `https://${domain}` });
      case "deployment list": return ok([{ id: args.includes("db") ? "d0" : "d1", status: args.includes("db") || checks++ > 0 ? (args.includes("db") ? "SUCCESS" : result) : "BUILDING" }]);
      case "logs d1": return { code: 0, out: "the log", err: "" };
    }
    if (args[0] === "link") return linked = folder, ok({});
    if (args[0] === "up") {
      for (const name of readdirSync(args[1]!)) sent[name] = existsSync(join(args[1]!, name, "main.ts")) ? readFileSync(join(args[1]!, name, "main.ts"), "utf8") : "";
      return ok({ deploymentId: "d1" });
    }
    return { code: 1, out: "", err: `not expected: ${args.join(" ")}` };
  };
  return { calls, variables, sent, railway };
}
async function deploy(root: string, host: ReturnType<typeof pretend>, options: Partial<DeployOptions> = {}) {
  const lines: string[] = [];
  const code = await deployToRailway(root, { environment: "production", values: { KEY: "hunter2" }, log: (text) => void lines.push(text), ask: { secret: async () => "", confirm: async () => true }, railway: host.railway, pause: async () => {}, install: async () => {}, open: async () => 200, ...options });
  return { code, text: lines.join("\n") };
}
/** Everything that changes something at Railway. */
const writes = (calls: string[]) => calls.filter((call) => /^(config apply|variable set|domain --service|up )/.test(call)).map((call) => call.split(" ").slice(0, 2).join(" ").replace(/^up .*/, "up"));

test("creates, stores secrets, gets an address, waits for the database, then sends the app", async () => {
  const host = pretend();
  const { code, text } = await deploy(repo(), host);
  expect(code).toBe(0);
  expect(writes(host.calls)).toEqual(["config apply", "variable set", "domain --service", "up"]);
  expect(host.calls.findIndex((call) => call.includes("--service db"))).toBeLessThan(host.calls.findIndex((call) => call.startsWith("up ")));
  expect(text).toContain("https://web.example.app answers with 200");
});

test("a secret's value is stored, but is never printed or put on a command line", async () => {
  const host = pretend();
  const root = repo();
  const { text } = await deploy(root, host);
  expect(host.variables.KEY).toBe("hunter2");
  expect(text + host.calls.join()).not.toContain("hunter2");
  expect(readFileSync(join(root, ".tracks/railway/production/railway.ts"), "utf8")).not.toContain("hunter2");
});

test("saying no changes nothing", async () => {
  const host = pretend();
  const { code } = await deploy(repo(), host, { ask: { secret: async () => "", confirm: async () => false } });
  expect([code, writes(host.calls)]).toEqual([1, []]);
});

test("without a terminal, only the exact plan that was approved goes ahead", async () => {
  const root = repo();
  const first = pretend();
  const { code, text } = await deploy(root, first, { ask: undefined });
  const approve = /--approve (\w+)/.exec(text)![1]!;
  expect([code, writes(first.calls)]).toEqual([0, []]);
  const changed = pretend({ changes: [{ summary: "Create service other", severity: "safe", kind: "resource.create" }] });
  expect((await deploy(root, changed, { ask: undefined, approve })).code).toBe(1);
  expect(writes(changed.calls)).toEqual([]);
  const same = pretend();
  expect((await deploy(root, same, { ask: undefined, approve })).code).toBe(0);
  expect(writes(same.calls)).toContain("config apply");
});

for (const change of [
  { summary: "Delete database db", severity: "destructive", kind: "resource.delete" },
  { summary: "Shrink volume", severity: "destructive", kind: "resource.update" },
  { summary: "Something new", severity: "safe", kind: "volume.replace" },
]) test(`stops before anything that is not known to be safe: ${change.summary}`, async () => {
  const host = pretend({ changes: [change] });
  await expect(deploy(repo(), host)).rejects.toThrow(change.summary);
  expect(writes(host.calls)).toEqual([]);
});

test("a secret with no value stops it before anything is created", async () => {
  const host = pretend();
  await expect(deploy(repo(), host, { values: {}, ask: undefined })).rejects.toThrow("no value: KEY");
  expect(writes(host.calls)).toEqual([]);
});

test("a secret Railway already has is left alone", async () => {
  const host = pretend({ already: { KEY: "old" } });
  expect((await deploy(repo(), host)).code).toBe(0);
  expect(host.variables.KEY).toBe("old");
});

test("a value that only works on this machine is refused", async () => {
  const file = join(repo(), "package.json");
  for (const [value, why] of [["http://localhost:3000", "this machine"], [file, "path of a file"]] as const) {
    const host = pretend();
    await expect(deploy(repo(), host, { values: { KEY: value } })).rejects.toThrow(why);
    expect(writes(host.calls)).toEqual([]);
  }
});

test("only committed files are sent, and never .env", async () => {
  const root = repo();
  writeFileSync(join(root, "src/main.ts"), "still being written");
  writeFileSync(join(root, ".env"), "KEY=x");
  const host = pretend();
  const { text } = await deploy(root, host);
  expect(host.sent.src).toBe("committed");
  expect(Object.keys(host.sent)).not.toContain(".env");
  expect(text).toContain("1 changed or new file is not committed");
});

test("a manifest that is not committed, or a missing project, stops it", async () => {
  const root = repo();
  writeFileSync(join(root, "infra.json"), JSON.stringify({ ...manifest(), name: "other" }));
  await expect(deploy(root, pretend())).rejects.toThrow("not committed");
  await expect(deploy(repo({ ...manifest(), railway: {} }), pretend())).rejects.toThrow("No Railway project");
});

test("a build that fails is reported with its log, never as a success", async () => {
  for (const result of ["FAILED", "CRASHED", "REMOVED"]) await expect(deploy(repo(), pretend({ result }), {})).rejects.toThrow(new RegExp(`${result}[\\s\\S]*the log`));
});

test("an app that starts but answers with an error is not a success", async () => {
  const { code, text } = await deploy(repo(), pretend(), { open: async () => 502 });
  expect(code).toBe(1);
  expect(text).toContain("answers with 502");
});

test("a value Railway stored wrongly stops the new version", async () => {
  const host = pretend({ stores: false });
  await expect(deploy(repo(), host)).rejects.toThrow("did not store KEY");
  expect(writes(host.calls)).not.toContain("up");
});

test("a values file can take a value from another file", async () => {
  const dir = repo();
  writeFileSync(join(dir, "key.json"), `{ "a": 1 }\n`);
  writeFileSync(join(dir, "values"), `A=1\nB=@${join(dir, "key.json")}\n`);
  expect(await readValues(join(dir, "values"))).toEqual({ A: "1", B: `{ "a": 1 }` });
});
