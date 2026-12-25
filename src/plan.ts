import { dirname, join, relative } from "node:path";
import { CLI_NAME, MANIFEST_FILE } from "./constants";
import { inEnvironment, partsUsed } from "./core/environment";
import type { Manifest } from "./core/manifest";
import { ManifestError } from "./core/store";
import { some } from "./guide/describe";
import { providers } from "./providers";
import type { DeployPlan } from "./providers/types";
import { nearest, readJson } from "./scanner/files";

/** Works out a deploy from the saved manifest. It never scans, and it contacts nothing. */
export function makePlan(root: string, manifest: Manifest, environment: string): { plan: DeployPlan; target: string } {
  const provider = providers.find((item) => item.name === manifest.target);
  if (!provider) throw new ManifestError(`${manifest.target ? `There is no target called "${manifest.target}".` : "No target is set."} Add "target": ${providers.map((item) => `"${item.name}"`).join(" or ")} to ${MANIFEST_FILE}.`);
  const plan = provider.plan(manifest, { root, environment });
  for (const [name, service] of Object.entries(manifest.services)) {
    const unset = service.orphaned ? [] : Object.entries(service.env).flatMap(([variable, source]) => ("optional" in source ? [variable] : []));
    const usesPostgres = Object.values(service.env).some((source) => "from" in source && inEnvironment(manifest, source.from.split(".")[0]!, environment).type === "postgres");
    const scripts = service.orphaned || service.migrate || !usesPostgres ? [] : migrationScripts(root, service.entry);
    // They change data, so one is named and never chosen.
    if (scripts.length > 0) plan.warnings.push(`Nothing updates the database for ${name}. If it needs that, add "migrate" to it in ${MANIFEST_FILE}, with the command that runs ${some(scripts, 4, " or ")}.`);
    if (unset.length > 0) plan.warnings.push(`${name} starts without ${some(unset, 10, ", ")}, so ${unset.length > 1 ? "they" : "it"} will have no value. If one matters, change it to { "secret": true } in ${MANIFEST_FILE}.`);
  }
  return { plan, target: provider.name };
}

/** Scripts that look like they apply migrations, in the root and beside the service. */
export function migrationScripts(root: string, entry: string): string[] {
  const own = nearest(dirname(join(root, entry)), "package.json", root);
  return [...new Set([root, ...(own ? [dirname(own)] : [])])].flatMap((dir) => Object.keys(readJson(join(dir, "package.json"))?.scripts ?? {}).filter((name) => /migrat|db:push/.test(name) && !/generat|creat|revert|rollback|down|undo|reset|dev/.test(name)).map((name) => `"${name}" in ${relative(root, dir) || "the root"}`));
}

const SYMBOLS = { create: "+", keep: "=", connect: "→", remove: "-" };

export function planText({ lines, problems, warnings }: DeployPlan): string {
  const width = Math.max(...lines.map((line) => line.what.length), 0);
  return [
    ...lines.map((line) => `${SYMBOLS[line.action]} ${line.action.padEnd(8)} ${line.what.padEnd(width)}   ${line.detail}`),
    ...warnings.map((text) => `! ${text}`),
    ...(problems.length > 0 ? ["", "This cannot be deployed yet:", ...problems.map((text) => `  ${text}`)] : []),
  ].join("\n");
}

/** Writes the generated files to a folder that Git ignores. They can always be made again from the manifest. */
export async function writePlan(root: string, target: string, plan: DeployPlan): Promise<string[]> {
  const folder = join(root, `.${CLI_NAME}`);
  if (Object.keys(plan.files).length > 0) await Bun.write(join(folder, ".gitignore"), "*\n");
  return Promise.all(Object.entries(plan.files).map(async ([path, text]) => {
    await Bun.write(join(folder, target, path), text);
    return `.${CLI_NAME}/${target}/${path}`;
  }));
}

/** True if the manifest matches what is committed, false if not, and undefined outside a Git repository. */
export function isCommitted(root: string): boolean | undefined {
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "ignore" });
  if (git("rev-parse", "--is-inside-work-tree").exitCode !== 0) return undefined;
  return git("ls-files", "--error-unmatch", MANIFEST_FILE).exitCode === 0 && git("diff", "--quiet", "HEAD", "--", MANIFEST_FILE).exitCode === 0;
}

/** Marks a resource as one the user supplies in an environment. `secrets` gives a secret's name for each part. */
export function connect(manifest: Manifest, name: string, environment: string, secrets: Record<string, string>): Manifest {
  const resource = manifest.resources[name];
  if (!resource) throw new ManifestError(`There is no resource called "${name}". There is: ${Object.keys(manifest.resources).join(", ") || "none"}.`);
  for (const [part, secret] of Object.entries(secrets)) if (!/^[A-Za-z_]\w*$/.test(secret)) throw new ManifestError(`--${part} takes the name of a secret, such as REDIS_URL. Never put a value here.`);
  const missing = partsUsed(manifest, name).filter((part) => !secrets[part] && !inEnvironment(manifest, name, environment)[part]);
  if (missing.length > 0) throw new ManifestError(`The app reads the ${missing.join(", ")} of ${name}. Give a secret name for each: ${missing.map((part) => `--${part} NAME`).join(" ")}`);
  const given = Object.fromEntries(Object.entries(secrets).map(([part, secret]) => [part, { secret }]));
  const environments = { ...resource.environments, [environment]: { ...resource.environments?.[environment], mode: "external" as const, ...given } };
  return { ...manifest, resources: { ...manifest.resources, [name]: { ...resource, environments } } };
}
