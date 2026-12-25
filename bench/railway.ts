/**
 * Checks generated Railway files with Railway's own SDK: the types must fit, and the project they describe must be valid.
 * Uses every downloaded app, whose code is read and never run. It needs no account and creates nothing.
 */
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRailwayContext, RAILWAY_GRAPH_VERSION, validateGraph } from "railway/iac";
import { emptyManifest } from "../src/core/manifest";
import { makePlan } from "../src/plan";
import { RAILWAY_SDK } from "../src/providers/railway";
import { scan } from "../src/scan";
import { save } from "./rescan";

const repo = join(import.meta.dir, "..");
const corpus = join(repo, ".corpus");
const apps = existsSync(corpus) ? readdirSync(corpus).filter((name) => !name.startsWith(".")) : [];
if (apps.length === 0) {
  console.log("SKIPPED: the real apps are not downloaded. Run: bun bench/fetch.ts");
  process.exit(0);
}
const PARTS = 4;
const [flag, part, folder] = process.argv.slice(2);
if (flag === "--part") {
  process.send!(await makeFiles(apps.filter((_, index) => index % PARTS === Number(part)), folder!));
  process.exit(0);
}
const failures: string[] = [];
const installed = (await Bun.file(join(repo, "node_modules/railway/package.json")).json()).version;
if (installed !== RAILWAY_SDK) failures.push(`the generated file asks for railway ${RAILWAY_SDK}, but ${installed} is what it is checked against`);

const out = realpathSync(mkdtempSync(join(tmpdir(), "railway-check-")));
let written = 0;
let services = 0;
const stopped: string[] = [];
try {
  symlinkSync(join(repo, "node_modules"), join(out, "node_modules"));
  await Bun.write(join(out, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, module: "Preserve", moduleResolution: "bundler", target: "ESNext", lib: ["ESNext"], types: [], skipLibCheck: true, noEmit: true }, include: ["*/railway.ts"] }));
  await Promise.all(Array.from({ length: PARTS }, async (_, index) => {
    let result: Made | undefined;
    const child = Bun.spawn(["bun", import.meta.path, "--part", String(index), out], { ipc: (message) => void (result = message), stdout: "inherit", stderr: "inherit" });
    await child.exited;
    if (!result) return void failures.push(`part ${index} did not finish`);
    written += result.written;
    services += result.services;
    stopped.push(...result.stopped);
    failures.push(...result.failures);
  }));
  const check = Bun.spawnSync(["bun", "check"], { cwd: out, stdout: "pipe", stderr: "pipe" });
  if (check.exitCode !== 0) failures.push(`the types do not fit:\n${check.stdout}${check.stderr}`);
  else console.log(check.stdout.toString().trim() || check.stderr.toString().trim());
} finally {
  rmSync(out, { recursive: true, force: true });
}
if (process.argv.includes("--stopped")) console.log(stopped.join("\n"));
if (written < 25) failures.push(`only ${written} files were made, too few to say much`);
console.log(`${written} files made for ${apps.length} apps (${services} services). ${stopped.length} apps were stopped with a reason; --stopped lists them.`);
for (const failure of failures) console.log(`  FAIL ${failure}`);
console.log(`\nGenerated Railway files: ${failures.length === 0 ? "PASS" : "FAIL"}`);
process.exitCode = failures.length === 0 ? 0 : 1;

interface Made { written: number; services: number; stopped: string[]; failures: string[] }

async function makeFiles(names: string[], out: string): Promise<Made> {
  const failures: string[] = [];
  const stopped: string[] = [];
  let written = 0;
  let services = 0;
  for (const app of names) {
    const root = realpathSync(join(corpus, app));
    const manifest = { ...save(emptyManifest(), scan(root), "yes").manifest, name: app, target: "railway" };
    const { plan } = makePlan(root, manifest, "production");
    const live = Object.values(manifest.services).length;
    services += live;
    if (plan.problems.length > 0) {
      if (live > 0) stopped.push(`${app}: ${plan.problems.join(" | ")}`);
      continue;
    }
    const path = join(out, app, "railway.ts");
    await Bun.write(path, plan.files["production/railway.ts"]!);
    written++;
    const { default: program } = await import(path);
    const definition = await program(createRailwayContext({ environment: "production" }));
    const problems = validateGraph({ version: RAILWAY_GRAPH_VERSION, project: { name: definition.name }, resources: definition.resources, edges: [] } as never);
    const names = definition.resources.map((item: { name: string }) => item.name).sort();
    const expected = [...Object.keys(manifest.services), ...Object.keys(manifest.resources)].sort();
    if (!Bun.deepEquals(names, expected)) problems.push(`has ${names}, not ${expected}`);
    for (const problem of problems) failures.push(`${app}: ${problem}`);
  }
  return { written, services, stopped, failures };
}
