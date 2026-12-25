import * as clack from "@clack/prompts";
import { existsSync, realpathSync, statSync } from "node:fs";
import { CLI_NAME, MANIFEST_FILE } from "./constants";
import { updateManifest, type Manifest } from "./core/manifest";
import { OUTPUTS } from "./scanner/connection";
import { ManifestError, readManifest, readOrEmpty, writeManifest } from "./core/store";
import { DeployError, deployToRailway, railwayCli, readValues } from "./deploy/railway";
import { dev } from "./dev";
import { keyOf, line, openQuestions, some, where } from "./guide/describe";
import { askSecret, Cancelled, confirm, terminal } from "./guide/prompter";
import { addedEntries, review } from "./guide/review";
import { DockerError } from "./local/docker";
import { connect, isCommitted, makePlan, planText, writePlan } from "./plan";
import { scan } from "./scan";

const USAGE = `Usage:
  ${CLI_NAME} [folder]                 scan, review and run, step by step
  ${CLI_NAME} scan [folder] [--json]   update ${MANIFEST_FILE}; --json only prints, and saves nothing
  ${CLI_NAME} dev [folder]             start the databases and run the app
  ${CLI_NAME} plan [folder]            show what a deploy would create; contacts nothing
      --env NAME                 which environment (default: production)
  ${CLI_NAME} deploy [folder]          preview, ask, then create it and start the app (Railway only for now)
      --env NAME --values FILE   FILE holds secret values as NAME=value, or NAME=@path to send a file
      --approve CODE             without a terminal, does the exact plan that printed this code
  ${CLI_NAME} connect NAME [folder]    use a database or bucket you already have
      --env NAME --url SECRET_NAME   also --host, --port, --user, --password, --database
                                     for a bucket: --bucket, --endpoint, --region, --accessKey, --secretKey`;

async function main(): Promise<number> {
  const { args, values } = takeValues(process.argv.slice(2));
  const flags = args.filter((arg) => arg.startsWith("-"));
  const words = args.filter((arg) => !arg.startsWith("-"));
  const command = ["scan", "dev", "plan", "deploy", "connect"].includes(words[0] ?? "") ? words.shift()! : "guide";
  const unknown = flags.filter((flag) => flag !== "--json" || command !== "scan");
  const { env: environment = "production", values: valuesFile, approve, ...parts } = values;
  const forDeploy = valuesFile !== undefined || approve !== undefined;
  const allowed = command === "deploy" ? Object.keys(parts).length === 0 : forDeploy ? false : command === "connect" ? true : command === "plan" ? Object.keys(parts).length === 0 : Object.keys(values).length === 0;
  const resource = command === "connect" ? words.shift() : undefined;
  if (!allowed || (command === "connect" && !resource) || !/^[a-z][a-z0-9-]*$/.test(environment)) return fail(USAGE);
  const folder = words[0] ?? ".";
  if (unknown.length > 0 || words.length > 1) return fail(USAGE);
  if (!existsSync(folder) || !statSync(folder).isDirectory()) return fail(`There is no folder called ${folder}.\n\n${USAGE}`);
  const root = realpathSync(folder);

  if (flags.includes("--json")) {
    console.log(JSON.stringify(scan(root, addedEntries(readOrEmpty(root))), null, 2));
    return 0;
  }
  if (command === "plan" || command === "connect") {
    const manifest = readManifest(root);
    if (!manifest) return fail(`There is no ${MANIFEST_FILE} yet. Run: ${CLI_NAME}`);
    if (command === "connect") {
      await writeManifest(root, connect(manifest, resource!, environment, parts));
      console.log(`${resource} is now one you supply in ${environment}. Saved to ${MANIFEST_FILE}, with the names of its secrets and no values.`);
      return 0;
    }
    const { plan, target } = makePlan(root, manifest, environment);
    console.log(`Plan for ${environment} on ${target}\n\n${planText(plan)}`);
    if (plan.problems.length > 0) return 1;
    if (isCommitted(root) === false) console.log(`! ${MANIFEST_FILE} has changes that are not committed. A deploy only follows a committed manifest.`);
    console.log(`\nNothing was created. The generated files are ${(await writePlan(root, target, plan)).join(", ")}`);
    return 0;
  }
  const interactive = !!process.stdin.isTTY && !!process.stdout.isTTY && !process.env.CI;
  if (command === "deploy") {
    const manifest = readManifest(root);
    if (!manifest) return fail(`There is no ${MANIFEST_FILE} yet. Run: ${CLI_NAME}`);
    if (manifest.target !== "railway") return fail(`Only Railway can be deployed to so far. Add "target": "railway" to ${MANIFEST_FILE}.`);
    const given = valuesFile === undefined ? {} : await readValues(valuesFile);
    return deployToRailway(root, { environment, values: given, approve, log: (text) => console.log(text), ask: interactive && approve === undefined ? { secret: askSecret, confirm } : undefined, railway: await railwayCli() });
  }
  if (command === "dev") {
    // The saved manifest is followed as it is. A scan only happens when there is none.
    const manifest = readManifest(root) ?? (interactive ? await guide(root) : await plainScan(root));
    return manifest ? run(root, manifest) : 1;
  }
  if (!interactive) return (await plainScan(root)) ? 0 : 1;
  const manifest = await guide(root, command === "guide");
  if (command === "scan") {
    clack.outro(`Next: ${CLI_NAME} dev`);
    return 0;
  }
  const next = await terminal.select("What next?", [{ value: "run", label: "Run it on this machine" }, { value: "add", label: "Add something the scan missed" }, { value: "stop", label: "Nothing for now" }]);
  if (next === "stop") {
    clack.outro(`Next: ${CLI_NAME} dev`);
    return 0;
  }
  return run(root, next === "add" ? await guide(root, true, true) : manifest);
}

/** The guided flow, up to saving the manifest. */
async function guide(root: string, intro = true, addMore = false): Promise<Manifest> {
  const previous = readOrEmpty(root);
  if (intro && !addMore) clack.intro(CLI_NAME);
  const begun = performance.now();
  const result = scan(root, addedEntries(previous));
  clack.log.step(`Scanned ${result.filesScanned} files in ${((performance.now() - begun) / 1000).toFixed(1)}s`);
  const manifest = await review(root, previous, result, (entries) => scan(root, entries), terminal, addMore);
  clack.log.success((await writeManifest(root, manifest)) ? `Saved to ${MANIFEST_FILE}` : `${MANIFEST_FILE} is already up to date`);
  reportOrphans(previous, manifest);
  return manifest;
}

/** With no terminal to ask in, an unanswered question stops the run, and nothing is saved. */
async function plainScan(root: string): Promise<Manifest | undefined> {
  const previous = readOrEmpty(root);
  const result = scan(root, addedEntries(previous));
  const open = openQuestions(previous, result);
  for (const finding of [...result.services, ...result.resources]) console.log(line(finding));
  if (result.services.length === 0 && addedEntries(previous).length === 0) console.log(`${result.resources.length === 0 ? "Nothing found. " : ""}No web service or worker was found, so there is nothing to run. Run ${CLI_NAME} in a terminal to add one by hand.`);
  if (open.gaps.length > 0) console.log(`\nThe scanner could not follow these, so something may be missing:\n${open.gaps.map((gap) => `  ${gap}`).join("\n")}`);
  if (open.optional.length > 0) console.log(`\nThe code starts without these, so they will have no value unless you say it needs them:\n${some(open.optional.map((item) => `  ${item.name}   ${where(item)}`), 20, "\n")}`);
  if (open.unsure.length > 0) {
    console.error(`\nThese need an answer. Run ${CLI_NAME} in a terminal, then commit ${MANIFEST_FILE}:\n${open.unsure.map((item) => `  ${line(item)}\n    ${item.question}`).join("\n")}`);
    return undefined;
  }
  for (const finding of open.clear) open.answers.set(keyOf(finding), "yes");
  // Nobody has looked at the gaps or the optional variables yet, so they are not recorded as seen.
  const manifest = { ...updateManifest(previous, result, open.answers), reviewed: previous.reviewed };
  console.log((await writeManifest(root, manifest)) ? `\nSaved to ${MANIFEST_FILE}` : `\n${MANIFEST_FILE} is already up to date`);
  reportOrphans(previous, manifest);
  return manifest;
}

function reportOrphans(previous: Manifest, manifest: Manifest): void {
  for (const [name, item] of Object.entries(manifest.resources)) if (item.orphaned && !previous.resources[name]?.orphaned) console.log(`! The code no longer uses ${item.type} "${name}". It is marked orphaned, and its data is kept.`);
}

function run(root: string, manifest: Manifest): Promise<number> {
  const stop = new Promise<void>((done) => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => done());
  });
  return dev(root, manifest, { log: (text) => console.log(text), stop });
}

/** Splits off options that take a value, written as `--env staging` or `--env=staging`. */
function takeValues(all: string[]): { args: string[]; values: Record<string, string> } {
  const args: string[] = [];
  const values: Record<string, string> = {};
  for (let i = 0; i < all.length; i++) {
    const option = new RegExp(`^--(env|values|approve|${OUTPUTS.join("|")})(?:=(.*))?$`).exec(all[i]!);
    if (option) values[option[1]!] = option[2] ?? all[++i] ?? "";
    else args.push(all[i]!);
  }
  return { args, values };
}

function fail(text: string): number {
  console.error(text);
  return 1;
}

process.exitCode = await main().catch((error: unknown) => {
  if (error instanceof Cancelled) {
    clack.cancel("Cancelled. Nothing was saved in this step.");
    return 130;
  }
  if (error instanceof ManifestError || error instanceof DockerError || error instanceof DeployError) return fail(error.message);
  throw error;
});
