import { existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { managerFor, type Manager } from "../local/command";
import { buildInputs, filesRunBy } from "../scanner/entries";
import { findSourceOfBuilt, nearest, readJson } from "../scanner/files";
import { frameworkCommand, isFrameworkConfig } from "../scanner/frameworks";

export interface ProductionPlan {
  /** The folder packages are installed in, from the root of the project. Empty for the root itself. */
  folder: string;
  /** From `folder`. */
  dockerfile?: string;
  build?: string;
  /** Missing when no script starts this service from a finished build. */
  start?: string;
}

/** Restarts on every change, or compiles as it goes. Neither belongs in production. */
const DEVELOPMENT = /\bwatch\b|--hot\b|nodemon|ts-node-dev|\btsnd\b|--inspect|\b(next|nuxi?t?|astro)\s+dev\b/;

const run = (manager: Manager, dir: string, script: string) =>
  dir === "" ? `${manager} run ${script}` : { npm: `npm --prefix ${dir} run ${script}`, pnpm: `pnpm --dir ${dir} run ${script}`, yarn: `yarn --cwd ${dir} run ${script}`, bun: `bun run --cwd ${dir} ${script}` }[manager];

/** Works out how the project builds and starts a service in production, from its Dockerfile or its own scripts. */
export function productionPlan(root: string, entry: string): ProductionPlan {
  const file = resolve(root, entry);
  const dir = dirname(nearest(dirname(file), "package.json", root) ?? join(root, "package.json"));
  const { manager, dir: lockDir, locked } = managerFor(dir, root);
  const base = locked || !readJson(join(root, "package.json"))?.workspaces ? lockDir : root;
  const scriptsIn = (at: string): Record<string, string> => readJson(join(at, "package.json"))?.scripts ?? {};
  const plan: ProductionPlan = { folder: relative(root, base) };

  const dockerfile = nearest(dirname(file), "Dockerfile", base);
  if (dockerfile) plan.dockerfile = relative(base, dockerfile);

  const starts = (at: string, name: string) => {
    const scripts = scriptsIn(at);
    const command = scripts[name]!;
    if (DEVELOPMENT.test(command) || /(^|[:_-])(dev|debug|test|watch|build|migrate|seed)([:_-]|$)/.test(name)) return false;
    if (/\b(npm|pnpm|yarn|bun)\s+(run\s+)?[\w:-]*dev\b/.test(command)) return false;
    if (isFrameworkConfig(file)) return at === dir && !!frameworkCommand(file)?.test(command);
    return filesRunBy(command, at, scripts).some((written) => {
      // `node .` runs the package's main file.
      const main = readJson(join(written, "package.json"))?.main;
      const path = typeof main === "string" ? resolve(written, main) : written;
      const owner = dirname(nearest(dirname(path), "package.json", root) ?? join(at, "package.json"));
      return findSourceOfBuilt(path, owner, buildInputs({ dir: owner, json: readJson(join(owner, "package.json")) ?? {} })) === file;
    });
  };
  const order = (name: string) => (/prod/.test(name) ? 0 : name === "start" ? 1 : 2);
  // The service's own scripts first, then the root's, which often starts each service by name.
  for (const at of new Set([dir, base])) {
    const name = Object.keys(scriptsIn(at)).sort((a, b) => order(a) - order(b)).find((item) => starts(at, item));
    if (!name) continue;
    plan.start = run(manager, relative(base, at), name);
    break;
  }
  // The root's build comes first: in a workspace it also builds the packages this service needs.
  const built = [base, dir].find((at) => existsSync(join(at, "package.json")) && scriptsIn(at).build);
  if (built) plan.build = run(manager, relative(base, built), "build");
  return plan;
}
