import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_NAME, MANIFEST_FILE } from "../constants";
import { inEnvironment } from "../core/environment";
import { ManifestError, readManifest } from "../core/store";
import { isCommitted, makePlan, planText, writePlan } from "../plan";
import { PORT, RAILWAY_SDK } from "../providers/railway";
import { readJson } from "../scanner/files";

export class DeployError extends Error {}

export interface Result { code: number; out: string; err: string }
/** Runs Railway's own CLI. Tests supply a pretend one. */
export type Railway = (args: string[], stdin?: string, folder?: string) => Promise<Result>;

export interface DeployOptions {
  environment: string;
  /** Values the user gives, by secret name. */
  values: Record<string, string>;
  /** The code printed by an earlier preview. Without a terminal, nothing is created until it is given back. */
  approve?: string;
  log: (text: string) => void;
  /** Missing without a terminal. */
  ask?: { secret(name: string): Promise<string>; confirm(message: string): Promise<boolean> };
  railway: Railway;
  /** Waits between checks on a running deploy. */
  pause?: () => Promise<unknown>;
  /** Puts Railway's SDK beside the generated file, which its CLI needs to read it. */
  install?: (folder: string) => Promise<void>;
  open?: (url: string) => Promise<number>;
}

/** Anything not listed stops the deploy, so a kind of change we have never seen cannot slip through. */
const SAFE = new Set(["resource.create", "resource.update", "variable.set", "variable.delete", "domain.create"]);
const WAITING = new Set(["QUEUED", "INITIALIZING", "WAITING", "BUILDING", "DEPLOYING"]);
const CHECKS = 180;

interface Change { summary: string; severity: string; kind: string }

/** Previews, asks, then creates and starts what the committed manifest describes. Returns the exit code. */
export async function deployToRailway(root: string, options: DeployOptions): Promise<number> {
  const { environment, log, ask, pause = () => Bun.sleep(5000), install = installSdk, open = visit } = options;
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (isCommitted(root) === undefined) throw new DeployError("A deploy sends the last commit, but this folder is not in a Git repository.");
  if (!isCommitted(root)) throw new DeployError(`${MANIFEST_FILE} has changes that are not committed. Check it, commit it, then deploy.`);
  const commit = git("rev-parse", "HEAD").stdout.toString().trim();

  // The plan reads scripts and Dockerfiles, so it must read the same files that are sent.
  const source = mkdtempSync(join(tmpdir(), `${CLI_NAME}-deploy-`));
  try {
    const archive = git("archive", "--format=tar", "HEAD");
    if (archive.exitCode !== 0) throw new DeployError(`Git could not read the last commit: ${archive.stderr}`);
    if (Bun.spawnSync(["tar", "-x", "-C", source], { stdin: archive.stdout }).exitCode !== 0) throw new DeployError("The last commit could not be unpacked.");
    const manifest = readManifest(source)!;
    const { plan } = makePlan(source, { ...manifest, name: manifest.name ?? root.split("/").at(-1) }, environment);
    log(`Deploying commit ${commit.slice(0, 7)} to ${environment} on Railway\n\n${planText(plan)}`);
    if (plan.problems.length > 0) return 1;
    const unsent = git("status", "--porcelain", "--", ".").stdout.toString().split("\n").filter(Boolean).length;
    if (unsent > 0) log(`! ${unsent} changed or new file${unsent > 1 ? "s are" : " is"} not committed, so ${unsent > 1 ? "they are" : "it is"} not part of this deploy.`);

    const project = manifest.railway?.project;
    if (!project) throw new DeployError(`No Railway project is set. Make an empty one with "railway init", then add "railway": { "project": "its-id" } to ${MANIFEST_FILE} and commit it.`);
    const at = ["--project", project, "--environment", environment];
    const call = async (args: string[], stdin?: string, folder?: string) => {
      const result = await options.railway(args, stdin, folder);
      if (result.code !== 0) throw new DeployError(`Railway refused "${args.slice(0, 2).join(" ")}": ${(result.err || result.out).trim()}`);
      return result.out;
    };
    const json = async <T>(args: string[], folder?: string): Promise<T> => {
      const out = await call([...args, "--json"], undefined, folder);
      try {
        return JSON.parse(out);
      } catch {
        // The answer may hold secret values, so it is not shown.
        throw new DeployError(`Railway's answer to "${args.slice(0, 2).join(" ")}" could not be read.`);
      }
    };

    await writePlan(root, "railway", plan);
    const folder = join(root, `.${CLI_NAME}`, "railway");
    await install(folder);
    // Railway refuses to apply a preview if the .railway folder it was made from has changed since.
    const base = join(folder, environment);
    const pinned = join(base, ".railway");
    rmSync(pinned, { recursive: true, force: true });
    mkdirSync(pinned);
    const file = join(pinned, "railway.ts");
    cpSync(join(base, "railway.ts"), file);
    const saved = join(base, "plan.json");
    const preview = await json<{ ok?: boolean; diagnostics?: unknown[]; changeSet?: { changes?: Change[] }; currentEnvironment?: { projectId: string; projectName: string; environmentId: string } }>(["config", "plan", "--file", file, ...at, "--out", saved], base);
    const changes = preview.changeSet?.changes;
    if (!preview.ok || !changes || !preview.currentEnvironment) throw new DeployError(`Railway could not preview this: ${JSON.stringify(preview.diagnostics ?? [])}`);
    const { projectName, projectId, environmentId } = preview.currentEnvironment;
    const refused = changes.filter((item) => !SAFE.has(item.kind) || (item.severity !== "safe" && item.kind !== "variable.delete"));
    if (refused.length > 0) throw new DeployError(`Nothing was changed. This would delete or replace something, which ${CLI_NAME} never does:\n${refused.map((item) => `  ${item.summary}`).join("\n")}\nIf you want it gone, delete it in Railway yourself, then deploy again.`);

    // A preview says nothing about a secret with no value, so each one is looked for.
    const present = new Set((await json<{ name: string }[]>(["service", "list", ...at])).map((item) => item.name));
    const variablesOf = (service: string) => json<Record<string, string>>(["variable", "list", "--service", service, ...at]);
    const given = plan.given ?? [];
    const missing: typeof given = [];
    for (const service of new Set(given.map((item) => item.service))) {
      const stored = present.has(service) ? await variablesOf(service) : {};
      missing.push(...given.filter((item) => item.service === service && !stored[item.variable]));
    }
    const names = [...new Set(missing.map((item) => item.secret))];
    const values: Record<string, string> = {};
    for (const name of names) {
      const value = options.values[name] || (ask ? await ask.secret(name) : "");
      if (value) values[name] = checked(name, value);
    }
    const unset = names.filter((name) => !values[name]);
    if (unset.length > 0) throw new DeployError(`Nothing was changed. These have no value: ${unset.join(", ")}. Put them in a file that Git ignores and add --values that-file.`);

    log(`\nRailway will do this in "${projectName}" (${environment}):\n${changes.length > 0 ? changes.map((item) => `  ${item.summary}`).join("\n") : "  no changes to its settings"}`);
    const live = Object.entries(manifest.services).filter(([, service]) => !service.orphaned);
    if (names.length > 0) log(`  Store ${names.join(", ")}`);
    log(`  Build and start ${live.map(([name]) => name).join(", ")}, with a public address for ${live.filter(([, service]) => service.kind === "web").map(([name]) => name).join(", ") || "none"}`);

    const code = new Bun.CryptoHasher("sha256").update(JSON.stringify([projectId, environmentId, commit, plan.files, changes, names])).digest("hex").slice(0, 8);
    if (ask) {
      if (!(await ask.confirm("Go ahead? Railway charges for what runs."))) {
        log("Nothing was changed.");
        return 1;
      }
    } else if (options.approve !== code) {
      log(`\nNothing was changed. ${options.approve ? "The plan is not the one that was approved. " : ""}To do exactly this, add: --approve ${code}`);
      return options.approve ? 1 : 0;
    }

    if (changes.length > 0) {
      // Applies the saved preview, not a new one. Railway refuses it if anything has changed since.
      // With a saved preview it ignores --project, so the folder of generated files is linked to the project instead.
      await call(["link", ...at, "--json"], undefined, base);
      await call(["config", "apply", "--plan", saved, "--yes", "--json"], undefined, base);
      log("✔ Created");
    }
    for (const { service, variable, secret } of missing) await call(["variable", "set", variable, "--stdin", "--skip-deploys", "--service", service, ...at], values[secret]!);
    for (const service of new Set(missing.map((item) => item.service))) {
      const stored = await variablesOf(service);
      const wrong = missing.filter((item) => item.service === service && stored[item.variable] !== values[item.secret]).map((item) => item.variable);
      if (wrong.length > 0) throw new DeployError(`Railway did not store ${wrong.join(", ")} for ${service} as given. No new version was started.`);
    }
    if (missing.length > 0) log(`✔ Stored ${names.length} secret${names.length > 1 ? "s" : ""}`);

    const addresses = new Map<string, string>();
    for (const [name, service] of live) if (service.kind === "web") {
      const where = ["--service", name, ...at];
      const port = Object.values(service.env).some((item) => "port" in item) ? ["--port", PORT] : [];
      const address = domainIn(await call(["domain", "list", ...where, "--json"])) ?? domainIn(await call(["domain", ...where, ...port, "--json"]));
      if (!address) throw new DeployError(`Railway gave no public address for ${name}. No new version was started.`);
      addresses.set(name, address);
    }

    const statusOf = async (service: string, id?: string) => {
      const list = await json<{ id: string; status: string }[]>(["deployment", "list", "--service", service, ...at]);
      return id ? list.find((item) => item.id === id)?.status : list[0]?.status;
    };
    const settled = async (service: string, id?: string) => {
      let status: string | undefined;
      for (let i = 0; i < CHECKS; i++) {
        status = await statusOf(service, id);
        if (status && !WAITING.has(status)) return status;
        await pause();
      }
      return `still ${status ?? "missing"} after ${CHECKS} checks`;
    };
    // Migrations run before the first version starts, so the database has to be up by then.
    for (const name of Object.keys(manifest.resources)) {
      const item = inEnvironment(manifest, name, environment);
      if (item.mode !== "managed" || item.orphaned || !["postgres", "redis"].includes(item.type)) continue;
      const status = await settled(name);
      if (status !== "SUCCESS") throw new DeployError(`${item.type} "${name}" did not start: ${status}. No new version of the app was started.`);
      log(`✔ ${item.type} "${name}" is running`);
    }

    const outcomes = await Promise.all(live.map(async ([name]) => {
      const out = await call(["up", source, "--path-as-root", "--service", name, ...at, "--detach", "--json", "--message", `${CLI_NAME} ${commit.slice(0, 7)}`]);
      const id = /"deploymentId"\s*:\s*"([^"]+)"/.exec(out)?.[1];
      if (!id) return `${name}: Railway did not say which deploy it started, so check it there`;
      log(`▶ ${name} is building`);
      const status = await settled(name, id);
      if (status === "SUCCESS") return void log(`✔ ${name} is running`);
      const logs = await Promise.all(["--build", "--deployment"].map((kind) => options.railway(["logs", id, kind, "--lines", "40", "--service", name, ...at])));
      return `${name}: ${status}\n${logs.map((item) => item.out.trim()).filter(Boolean).join("\n")}`;
    }));
    const failed = outcomes.filter((item): item is string => !!item);
    if (failed.length > 0) throw new DeployError(`This did not start. Any version that was already running still is.\n${failed.join("\n")}`);

    let broken = false;
    for (const [name, address] of addresses) {
      let status = 0;
      // A new address can take a moment to work.
      for (let i = 0; i < 24 && (status === 0 || status === 404 || status >= 500); i++) {
        if (i > 0) await pause();
        status = await open(`https://${address}/`).catch(() => 0);
      }
      const bad = status === 0 || status >= 500;
      broken ||= bad;
      log(`${bad ? "!" : "✔"} ${name}: https://${address} ${status === 0 ? "does not answer" : `answers with ${status}`}`);
    }
    return broken ? 1 : 0;
  } finally {
    rmSync(source, { recursive: true, force: true });
  }
}

const domainIn = (text: string) => /"domain"\s*:\s*"(?:https?:\/\/)?([^"/]+)/.exec(text)?.[1];

/** Catches the two mistakes a copied .env makes: an address or a file that only exists on this machine. */
function checked(name: string, value: string): string {
  if (/\b(localhost|127\.0\.0\.1)\b/.test(value)) throw new DeployError(`Nothing was changed. The value for ${name} points at this machine, which Railway cannot reach.`);
  if (/^[~/][^\n]*$/.test(value) && existsSync(value.replace(/^~/, homedir()))) throw new DeployError(`Nothing was changed. The value for ${name} is the path of a file on this machine. To send what is in the file, write ${name}=@ followed by the path.`);
  return value;
}

/** Reads a file of NAME=value lines. `NAME=@path` takes the value from another file. */
export async function readValues(path: string): Promise<Record<string, string>> {
  if (!existsSync(path)) throw new ManifestError(`There is no file called ${path}.`);
  const { parseEnv } = await import("node:util");
  const values = Object.entries(parseEnv(await Bun.file(path).text()) as Record<string, string>);
  return Object.fromEntries(await Promise.all(values.map(async ([name, value]) => {
    if (!value.startsWith("@")) return [name, value];
    const from = value.slice(1).replace(/^~/, homedir());
    if (!existsSync(from)) throw new ManifestError(`${name} names a file that does not exist.`);
    return [name, (await Bun.file(from).text()).trim()];
  })));
}

async function installSdk(folder: string): Promise<void> {
  if (readJson(join(folder, "node_modules/railway/package.json"))?.version === RAILWAY_SDK) return;
  const child = Bun.spawn(["bun", "install", "--silent"], { cwd: folder, stdout: "ignore", stderr: "pipe" });
  if ((await child.exited) !== 0) throw new DeployError(`Railway's SDK could not be installed: ${await new Response(child.stderr).text()}`);
}

const visit = async (url: string) => (await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(15_000) })).status;

/** Finds Railway's CLI and checks that it is signed in. */
export async function railwayCli(): Promise<Railway> {
  const own = join(homedir(), ".railway/bin/railway");
  const path = Bun.which("railway") ?? (existsSync(own) ? own : undefined);
  if (!path) throw new DeployError("Railway's command line tool is not installed. See https://docs.railway.com/cli");
  const railway: Railway = async (args, stdin, folder) => {
    // Railway's SDK asks the program named in `_` for its version. A shell sets that, but here it would be Bun.
    const child = Bun.spawn([path, ...args], { cwd: folder, env: { ...process.env, _: path }, stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, out, err };
  };
  if ((await railway(["whoami"])).code !== 0) throw new DeployError("You are not signed in to Railway. Run: railway login");
  return railway;
}
