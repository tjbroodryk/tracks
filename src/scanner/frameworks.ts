import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { isFile, type Package } from "./files";

/** Frameworks that start the app themselves, so no file in the project calls `listen`. They are not detected yet. */
const FRAMEWORKS = [
  { name: "Next.js", command: /(^|\s)next\s+(dev|start)\b/, config: "next.config" },
  { name: "Nuxt", command: /(^|\s)nuxi?t?\s+(dev|start|preview)\b/, config: "nuxt.config" },
  { name: "Astro", command: /(^|\s)astro\s+(dev|preview)\b/, config: "astro.config" },
];
const CONFIG = /(^|\/)(next|nuxt|astro)\.config\.[cm]?[jt]s$/;
const NOT_SERVED = /(^|\/)(node_modules|scripts|tests?|__tests__|e2e|dist|build|coverage|\.[^/]+)(\/|$)|\.(test|spec|stories|config|d)\.[cm]?[jt]sx?$/;

/** The config file stands for the whole app when a framework decides which files to load. */
export const isFrameworkConfig = (file: string) => CONFIG.test(file);

export const frameworkCommand = (file: string) => FRAMEWORKS.find((item) => file.includes(`${item.config}.`))?.command;

/** Every source file the framework could load. */
export function filesOfApp(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((item) => {
    const path = join(dir, item.name);
    if (NOT_SERVED.test(`/${item.name}`)) return [];
    if (item.isDirectory()) return filesOfApp(path);
    return /\.[cm]?[jt]sx?$/.test(item.name) ? [path] : [];
  });
}

/** Says which apps were seen but cannot be scanned yet, and how to add them. */
export function unsupportedApps(root: string, packages: Package[], added: string[]): string[] {
  return packages.flatMap((pkg) => {
    const commands = Object.values<unknown>(pkg.json.scripts ?? {}).filter((item): item is string => typeof item === "string");
    const framework = FRAMEWORKS.find((item) => commands.some((command) => item.command.test(command)));
    if (!framework) return [];
    const config = ["ts", "mts", "js", "mjs", "cjs"].map((ext) => join(pkg.dir, `${framework.config}.${ext}`)).find(isFile);
    if (config && added.includes(relative(root, config))) return [];
    const where = relative(root, pkg.dir) || "This project";
    return [`${where} is a ${framework.name} app, which is not detected yet${config ? `. Add it by hand with ${relative(root, config)}` : ""}`];
  });
}
