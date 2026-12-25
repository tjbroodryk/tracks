import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { filesRunBy } from "../scanner/entries";
import { frameworkCommand, isFrameworkConfig } from "../scanner/frameworks";
import { findSource, nearest, readJson, readText } from "../scanner/files";

export type Manager = "npm" | "pnpm" | "yarn" | "bun";
const LOCKS: [file: string, manager: Manager][] = [["bun.lock", "bun"], ["bun.lockb", "bun"], ["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["package-lock.json", "npm"]];

export function managerFor(dir: string, root: string): { manager: Manager; dir: string; locked: boolean } {
  // A lockfile further up wins over a "packageManager" field nearer by, because workspaces are installed from the root.
  let named: { manager: Manager; dir: string; locked: false } | undefined;
  for (let at = dir; ; at = dirname(at)) {
    for (const [file, manager] of LOCKS) if (existsSync(join(at, file))) return { manager, dir: at, locked: true };
    const field = /^(npm|pnpm|yarn|bun)@/.exec(readJson(join(at, "package.json"))?.packageManager ?? "")?.[1];
    if (field) named ??= { manager: field as Manager, dir: at, locked: false };
    if (at === root || at === dirname(at)) return named ?? { manager: "npm", dir, locked: false };
  }
}

export interface RunPlan {
  dir: string;
  command: string[];
  /** Set when dependencies are missing. */
  install?: { dir: string; command: string[] };
}

/** Works out how the project itself starts a service in development, and falls back to running the entry file. */
export function runPlan(root: string, entry: string): RunPlan {
  const file = resolve(root, entry);
  const dir = dirname(nearest(dirname(file), "package.json", root) ?? join(root, "package.json"));
  const json = readJson(join(dir, "package.json")) ?? {};
  const scripts: Record<string, string> = json.scripts ?? {};
  const { manager, dir: lockDir, locked } = managerFor(dir, root);

  const order = (name: string) => (/^dev$/.test(name) ? 0 : /dev/.test(name) ? 1 : /^start$/.test(name) ? 2 : 3);
  const nodemon = readJson(join(dir, "nodemon.json"))?.exec ?? json.nodemonConfig?.exec;
  // Only scripts that run the source are used. `node dist/x.js` needs a build that a fresh clone does not have.
  const script = Object.keys(scripts)
    .filter((name) => /dev|start|serve|server|worker/.test(name) && !/test|debug|migrate|seed|build/.test(name))
    .sort((a, b) => order(a) - order(b))
    .find((name) => (isFrameworkConfig(file) ? frameworkCommand(file)?.test(scripts[name]!) : filesRunBy(/nodemon\s*$/.test(scripts[name]!) && nodemon ? nodemon : scripts[name]!, dir, scripts).some((path) => findSource(path) === file)));
  const runsOnBun = manager === "bun" || /\bBun\./.test(readText(file) ?? "");
  const command = script ? [manager, "run", script] : runsOnBun ? ["bun", "--watch", file] : ["npx", "--yes", "tsx", "watch", file];

  const needsInstall = Object.keys({ ...json.dependencies, ...json.devDependencies }).length > 0 && !nearest(dir, "node_modules", root);
  const frozen: Record<Manager, string[]> = { npm: ["npm", "ci"], pnpm: ["pnpm", "install", "--frozen-lockfile"], yarn: ["yarn", "install"], bun: ["bun", "install", "--frozen-lockfile"] };
  return { dir, command, ...(needsInstall && { install: { dir: lockDir, command: locked ? frozen[manager] : [manager, "install"] } }) };
}
