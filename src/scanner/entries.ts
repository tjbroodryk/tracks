import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { findSource, findSourceOfBuilt, isFile, readJson, readText, type Package } from "./files";

export interface Entry {
  file: string;
  pkg: Package;
  /** Where the entry was named, for messages: `package.json "start"`. */
  from: string;
}

const PRODUCTION_SCRIPT = /^(start|serve|server|worker|prod|production)([:_-].+)?$|[:_-](start|serve|server|worker)$/;
const DEVELOPMENT_SCRIPT = /^dev([:_-].+)?$|[:_-]dev$/;
/** Development commands worth reading even when there is a production one, because they start something else. */
const BACKGROUND = /worker|queue|cron|consumer|job|scheduler|processor/;
const NOT_A_SERVICE =
  /(^|[:_-])(test|tests|e2e|lint|migrate|migration|migrations|seed|build|generate|codegen|studio|typecheck|docs|storybook|bench|benchmark|email|db|debug|docker|setup|types)([:_-]|$)/;

const RUNNERS = new Set(["node", "bun", "tsx", "ts-node", "ts-node-dev", "ts-node-esm", "nodemon", "deno", "pm2", "pm2-runtime", "swc-node", "vite-node", "babel-node", "tsnd"]);
const WRAPPERS = new Set(["npx", "bunx", "exec", "cross-env", "dotenv", "dotenvx", "doppler", "infisical", "env", "dumb-init", "tini", "--", "pnpm", "yarn", "npm"]);
const VALUE_FLAGS = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-c", "--config", "-p", "--project", "-P", "--tsconfig", "--env-file", "--ignore", "--ignore-watch", "--watch-path", "-w", "--ext", "-e", "--name", "--preload", "--signal", "--delay"]);
const SOURCE_FILE = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/;

/** Splits a command into words, keeping quoted text whole. */
function words(command: string): string[] {
  return [...command.matchAll(/"((?:\\.|[^"\\])*)"|'([^']*)'|(&&|\|\||[;&|])|([^\s;&|"']+)/g)].map(
    (match) => match[1]?.replace(/\\(.)/g, "$1") ?? match[2] ?? match[3] ?? match[4]!,
  );
}

/** Finds the files a command runs. Paths are returned as written, joined to the folder the command runs in. */
export function filesRunBy(command: string, cwd: string, scripts: Record<string, string>, seen = new Set<string>()): string[] {
  const files: string[] = [];
  let dir = cwd;
  const segments: string[][] = [[]];
  for (const word of words(command)) {
    if (/^(&&|\|\||;|&|\|)$/.test(word)) segments.push([]);
    else segments.at(-1)!.push(word);
  }

  for (const segment of segments) {
    let args = segment.filter((word) => !/^[A-Z_][A-Z0-9_]*=/i.test(word));
    // dotenv -e .env -- node dist/main.js
    const split = args.indexOf("--");
    if (args.slice(0, Math.max(split, 0)).some((word) => /^(dotenv|dotenvx|doppler|infisical)$/.test(word))) args = args.slice(split + 1);
    if (args[0] === "cd" && args[1]) {
      dir = resolve(dir, args[1]);
      continue;
    }
    // concurrently "a" "b", tsup --onSuccess "node dist/index.js"
    for (const quoted of args.filter((word) => word.includes(" "))) files.push(...filesRunBy(quoted, dir, scripts, seen));

    const called = scriptCalled(args, scripts);
    if (called && !seen.has(called)) {
      files.push(...filesRunBy(scripts[called]!, dir, scripts, new Set([...seen, called])));
      continue;
    }
    if (args.includes("nest") && args.includes("start")) {
      const named = args[args.indexOf("--entryFile") + 1];
      files.push(join(dir, "src", args.includes("--entryFile") && named ? named : "main"));
      continue;
    }

    let at = 0;
    while (at < args.length && (WRAPPERS.has(args[at]!) || args[at]!.startsWith("-") || args[at] === "run")) at++;
    if (!RUNNERS.has(args[at] ?? "")) continue;
    const runner = args[at];
    let rest = args.slice(at + 1);
    if (rest[0] === "run" || rest[0] === "watch" || rest[0] === "start") rest = rest.slice(1);
    if (runner === "bun" && (rest[0] === "build" || rest[0] === "test")) continue;
    for (let i = 0; i < rest.length; i++) {
      const word = rest[i]!;
      if (VALUE_FLAGS.has(word)) i++;
      else if (!word.startsWith("-") && word !== "watch" && !word.includes(" ") && !RUNNERS.has(word)) {
        files.push(resolve(dir, word));
        break;
      }
    }
  }
  return files;
}

/** `npm run x`, `yarn x`, `pnpm x` and `bun run x` name another script in the same package. */
function scriptCalled(args: string[], scripts: Record<string, string>): string | undefined {
  if (!["npm", "yarn", "pnpm", "bun"].includes(args[0] ?? "")) return undefined;
  if (args.some((arg) => /^(--filter|-F|--workspace|-w|--prefix|-C|--cwd|workspaces?)(=|$)/.test(arg))) return undefined;
  const name = args.slice(1).find((arg) => arg !== "run" && !arg.startsWith("-"));
  return name && scripts[name] !== undefined ? name : undefined;
}

/** Source files named by the package's build, used to map dist/index.js back to its source. */
export function buildInputs(pkg: Package): string[] {
  const texts = Object.entries<string>(pkg.json.scripts ?? {}).filter(([name]) => /build|bundle|compile/.test(name)).map(([, command]) => command);
  for (const name of listDir(pkg.dir)) if (/^(vite|tsup|tsdown|esbuild|build|rollup|webpack|unbuild)(\.config)?\.[cm]?[jt]s$/.test(name)) texts.push(readText(join(pkg.dir, name)) ?? "");
  const found = new Set<string>();
  for (const text of texts)
    for (const [token] of text.matchAll(/[\w@./-]+\.[cm]?tsx?\b/g)) {
      const path = resolve(pkg.dir, token);
      if (isFile(path) && !/\.config\.|\.d\.ts$/.test(path)) found.add(path);
    }
  return [...found];
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Start commands from Dockerfiles and Procfiles in a folder. */
function deployCommands(dir: string): { command: string; from: string }[] {
  const found: { command: string; from: string }[] = [];
  for (const name of listDir(dir)) {
    if (/^Dockerfile|\.Dockerfile$/i.test(name) && !/dev|test/i.test(name)) {
      const text = (readText(join(dir, name)) ?? "").replace(/\\\r?\n/g, " ");
      // Only the last CMD in a Dockerfile takes effect.
      for (const keyword of ["CMD", "ENTRYPOINT"]) {
        const line = [...text.matchAll(new RegExp(`^${keyword}\\s+(.+)$`, "gm"))].at(-1)?.[1]?.trim();
        if (line) found.push({ command: beforeCopy(shellForm(line), text), from: name });
      }
    }
    if (name === "Procfile")
      for (const [, command] of (readText(join(dir, name)) ?? "").matchAll(/^[\w-]+:\s*(.+)$/gm)) found.push({ command: command!, from: name });
  }
  // A shell script used as the entry point usually ends by running the app.
  for (const item of [...found]) {
    const script = /(?:^|[\s/])([\w.-]+\.sh)\b/.exec(item.command)?.[1];
    const text = script && readText(join(dir, script));
    if (text) for (const [, command] of text.matchAll(/^\s*exec\s+(.+)$/gm)) found.push({ command: command!, from: script! });
  }
  return found;
}

/**
 * Undoes the copy into the final image. After `COPY --from=build /repo/apps/api/dist ./dist`, the command
 * `node dist/main.js` runs what was apps/api/dist/main.js in the repo.
 */
function beforeCopy(command: string, dockerfile: string): string {
  const folders = [...dockerfile.matchAll(/^WORKDIR\s+(\S+)/gm)].map((match) => match[1]!.replace(/\/$/, ""));
  const relative = (path: string) => {
    const folder = folders.find((item) => path === item || path.startsWith(`${item}/`));
    return (folder ? path.slice(folder.length + 1) : path).replace(/^\.\//, "").replace(/\/$/, "");
  };
  for (const [, from, to] of dockerfile.matchAll(/^COPY\s+(?:--\S+\s+)*--from=\S+\s+(?:--\S+\s+)*(\S+)\s+(\S+)\s*$/gm)) {
    const [source, target] = [relative(from!), relative(to!)];
    if (!source || !target || target === "." || source === target) continue;
    const moved = command.split(" ").map((word) => (relative(word).startsWith(`${target}/`) ? source + relative(word).slice(target.length) : word)).join(" ");
    if (moved !== command) return moved;
  }
  return command;
}

function shellForm(line: string): string {
  if (!line.startsWith("[")) return line;
  try {
    const parts: string[] = JSON.parse(line);
    // ["sh", "-c", "node dist/index.js"] runs its last part.
    if (/(^|\/)(ba|z)?sh$/.test(parts[0] ?? "") && parts[1]?.startsWith("-")) return parts.slice(2).join(" ");
    return parts.join(" ");
  } catch {
    return line;
  }
}

/**
 * Finds the files the app is started from. Production commands win: a development command is used only when no
 * production command with the same suffix leads to a source file (`dev:worker` stands in for `start:worker`).
 */
export function findEntries(root: string, packages: Package[]): Entry[] {
  const entries = new Map<string, Entry>();
  /** The innermost package a file is in, because a command in one package can run another's build. */
  const ownerOf = (path: string, fallback: Package) => packages.filter((pkg) => path.startsWith(`${pkg.dir}/`)).sort((a, b) => b.dir.length - a.dir.length)[0] ?? fallback;

  for (const pkg of packages) {
    const scripts: Record<string, string> = pkg.json.scripts ?? {};
    const toSource = (path: string) => {
      const target = path === pkg.dir && typeof pkg.json.main === "string" ? resolve(pkg.dir, pkg.json.main) : path;
      const owner = ownerOf(target, pkg);
      return findSourceOfBuilt(target, owner.dir, buildInputs(owner));
    };
    const nodemon = readJson(join(pkg.dir, "nodemon.json")) ?? pkg.json.nodemonConfig;
    const add = (command: string, from: string): boolean => {
      let any = false;
      // `nodemon` with no file runs the command in its config.
      if (/(^|[\s;&])nodemon\s*$/.test(command) && typeof nodemon?.exec === "string") command = nodemon.exec;
      for (const path of filesRunBy(command, pkg.dir, scripts)) {
        const file = toSource(path);
        if (!file || !SOURCE_FILE.test(file) || !file.startsWith(root)) continue;
        any = true;
        if (!entries.has(file)) entries.set(file, { file, pkg: ownerOf(file, pkg), from });
      }
      return any;
    };

    const suffix = (name: string) => name.replace(/(^|[:_-])(start|serve|server|prod|production|dev)(?=$|[:_-])/g, "").replace(/^[:_-]/, "");
    const covered = new Set<string>();
    for (const { command, from } of deployCommands(pkg.dir)) if (add(command, from)) covered.add("");
    for (const [name, command] of Object.entries(scripts))
      if (PRODUCTION_SCRIPT.test(name) && !DEVELOPMENT_SCRIPT.test(name) && !NOT_A_SERVICE.test(name) && add(command, `package.json "${name}"`)) covered.add(suffix(name));
    // Development commands are not added to `covered`, so several of them can each start something.
    for (const [name, command] of Object.entries(scripts))
      if (DEVELOPMENT_SCRIPT.test(name) && !NOT_A_SERVICE.test(name) && !covered.has(suffix(name)) && (covered.size === 0 || BACKGROUND.test(name))) add(command, `package.json "${name}"`);
  }

  if (entries.size === 0) {
    for (const pkg of packages)
      for (const name of ["src/index", "src/server", "src/main", "src/app", "server/index", "index", "server"]) {
        const file = findSource(join(pkg.dir, name));
        if (file) {
          entries.set(file, { file, pkg, from: "conventional name" });
          break;
        }
      }
  }
  return [...entries.values()];
}
