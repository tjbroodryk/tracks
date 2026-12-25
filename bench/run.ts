/**
 * Scores the scanner against hand-written labels for real apps.
 *
 *   bun run bench                     every app, compared with the saved baseline
 *   bun run bench --set tuning        one set
 *   bun run bench --app polly         one app, with every item listed
 *   bun run bench --update-baseline   accept the current results as the new baseline
 *
 *   bun run bench --require-target    also fail if a blind set misses the phase 0 target
 *
 * Exits with 1 if anything got worse than the baseline or a scan failed. Missing the target is always printed.
 */
import { rescanProblems } from "./rescan";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import type { ScanResult } from "../src/scanner/types";
import allApps from "./apps.json";
import { CORPUS, fetchApps } from "./fetch";
import { compare, score, total, type Totals } from "./score";
import type { App, Item, Label } from "./types";

const TARGET = 0.9;
const TIMEOUT_MS = 30_000;
const BASELINE = join(import.meta.dir, "baseline.json");

const args = process.argv.slice(2);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const [onlySet, onlyApp] = [option("--set"), option("--app")];
const apps = (allApps as App[]).filter((app) => (!onlySet || app.set === onlySet) && (!onlyApp || app.name === onlyApp));
if (apps.length === 0) {
  console.error("No app matches.");
  process.exit(1);
}

const colour = (code: number, text: string) => (process.stdout.isTTY ? `\x1b[${code}m${text}\x1b[0m` : text);
const [red, green, yellow, dim] = [31, 32, 33, 2].map((code) => (text: string) => colour(code, text)) as [Paint, Paint, Paint, Paint];
type Paint = (text: string) => string;

interface Run {
  app: App;
  items: Item[];
  seconds: number;
  error?: string;
  result?: ScanResult;
}

async function run(app: App): Promise<Run> {
  const label: Label = await Bun.file(join(import.meta.dir, "labels", app.set, `${app.name}.json`)).json();
  const started = performance.now();
  const child = Bun.spawn(["bun", join(import.meta.dir, "../src/cli.ts"), "scan", join(CORPUS, app.name, app.root), "--json"], { stdout: "pipe", stderr: "pipe", timeout: TIMEOUT_MS });
  const [output, errors, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const seconds = (performance.now() - started) / 1000;
  if (code !== 0) return { app, items: score(label, { services: [], resources: [], settings: [], entries: [], filesScanned: 0, warnings: [] }), seconds, error: child.signalCode ? `stopped after ${TIMEOUT_MS / 1000}s` : errors.trim().slice(0, 1500) };
  const result: ScanResult = JSON.parse(output);
  return { app, items: score(label, result), seconds, result };
}

/** Labels for blind apps were locked before the scanner first saw them. Any later change has to be explained. */
async function changedLabels(): Promise<string[]> {
  const changed: string[] = [];
  for (const set of new Set(apps.map((app) => app.set))) {
    if (set === "tuning") continue;
    const lock = await Bun.file(join(import.meta.dir, `labels/${set}.sha256`)).text();
    for (const line of lock.trim().split("\n")) {
      const [hash, name] = line.split(/\s+/) as [string, string];
      const text = await Bun.file(join(import.meta.dir, "labels", set, name)).bytes();
      if (new Bun.CryptoHasher("sha256").update(text).digest("hex") !== hash) changed.push(`${set}/${name}`);
    }
  }
  return changed;
}

await fetchApps(apps.map((app) => app.name));
const queue = [...apps];
const runs: Run[] = [];
await Promise.all(
  Array.from({ length: Math.max(2, Math.min(6, availableParallelism() - 2)) }, async () => {
    for (let app = queue.shift(); app; app = queue.shift()) runs.push(await run(app));
  }),
);
runs.sort((a, b) => apps.indexOf(a.app) - apps.indexOf(b.app));

const baseline: Record<string, Item[]> = (await Bun.file(BASELINE).exists()) ? await Bun.file(BASELINE).json() : {};
let failed = false;
let targetMissed = false;

const summary = (totals: Totals) => `${String(totals.found).padStart(3)}/${String(totals.expected).padEnd(3)} ${String(totals.asked).padStart(5)} ${String(totals.missed).padStart(6)} ${String(totals.invented).padStart(8)} ${String(totals.wrongQuestions).padStart(8)} ${String(totals.envsRight).padStart(5)}/${String(totals.found + totals.asked).padEnd(4)}`;
const marks: Partial<Record<Item["outcome"], string>> = { missed: red("MISSED"), invented: red("INVENTED"), "wrong-question": yellow("WRONG QUESTION"), asked: yellow("asked"), found: green("found"), later: dim("later") };

for (const set of ["nest", "final", "fresh", "test", "tuning"] as const) {
  const inSet = runs.filter((item) => item.app.set === set);
  if (inSet.length === 0) continue;
  console.log(`\n${set.toUpperCase().padEnd(22)}  found   asked missed invented wrong-qs variables  files  time`);
  for (const { app, items, seconds, error, result } of inSet) {
    console.log(`${app.name.padEnd(22)} ${summary(total(items))} ${String(result?.filesScanned ?? "-").padStart(6)} ${seconds.toFixed(1)}s`);
    if (error) {
      failed = true;
      console.log(red(`  scan failed: ${error}`));
    }
    for (const item of items) {
      const noteworthy = ["missed", "invented", "wrong-question", "asked"].includes(item.outcome) || item.envsRight === false || item.placeRight === false;
      if (!onlyApp && !noteworthy) continue;
      console.log(`  ${marks[item.outcome]} ${item.id}${item.detail ? dim(`  ${item.detail}`) : ""}${item.placeRight === false ? yellow("  (points at a different file than the label)") : ""}`);
    }
    if (onlyApp && result) console.log(dim(`  entries: ${result.entries.join(", ")}\n  ${result.warnings.slice(0, 15).join("\n  ")}`));
  }
  for (const group of ["resource", "service", "bucket"] as const) console.log(`${`all ${group}s`.padEnd(22)} ${summary(total(inSet.flatMap((item) => item.items.filter((entry) => entry.group === group))))}`);
}

const unstable = runs.flatMap(({ app, result }) => (result ? rescanProblems(result).map((text) => `${app.name}: ${text}`) : []));
console.log(unstable.length === 0 ? `\nRescanning is stable for all ${runs.length} apps.` : red(`\nRescanning is not stable:\n  ${unstable.join("\n  ")}`));
if (unstable.length > 0) failed = true;

const worse = runs.flatMap(({ app, items }) => compare(baseline[app.name] ?? items, items).worse.map((text) => `${app.name}: ${text}`));
const better = runs.flatMap(({ app, items }) => compare(baseline[app.name] ?? items, items).better.map((text) => `${app.name}: ${text}`));
if (worse.length) console.log(red(`\nWorse than the baseline:\n  ${worse.join("\n  ")}`));
if (better.length) console.log(green(`\nBetter than the baseline:\n  ${better.join("\n  ")}`));
if (!worse.length && !better.length && Object.keys(baseline).length) console.log("\nNo change from the baseline.");

/** The blind sets decide phase 0. Only a first run is truly blind, so those are kept in bench/results. */
for (const set of ["nest", "final", "fresh", "test"] as const) {
  const inSet = runs.filter((item) => item.app.set === set);
  if (inSet.length === 0 || inSet.length !== allApps.filter((app) => app.set === set).length) continue;
  const totals = total(inSet.flatMap((item) => item.items.filter((entry) => entry.group !== "bucket")));
  const reached = (totals.found + totals.asked) / totals.expected;
  const passed = reached >= TARGET && totals.invented === 0;
  console.log(`\nPhase 0 target on ${set}: find 90%, invent none. ${passed ? green("PASS") : red("FAIL")}`);
  console.log(`  ${(reached * 100).toFixed(0)}% found (${((totals.found / totals.expected) * 100).toFixed(0)}% without asking), ${totals.invented} invented, ${totals.wrongQuestions} wrong questions`);
  if (!passed) targetMissed = true;
}
const changed = await changedLabels();
if (changed.length) console.log(yellow(`\nBlind labels changed since they were locked (see bench/CORRECTIONS.md): ${changed.join(", ")}`));

const output = option("--out");
const snapshot = Object.fromEntries(runs.map(({ app, items }) => [app.name, items]));
if (output) await Bun.write(output, JSON.stringify(snapshot, null, 2) + "\n");
if (args.includes("--update-baseline")) {
  await Bun.write(BASELINE, JSON.stringify({ ...baseline, ...snapshot }, null, 2) + "\n");
  console.log("\nBaseline saved.");
} else if (worse.length) failed = true;
if (targetMissed && args.includes("--require-target")) failed = true;
process.exit(failed ? 1 : 0);
