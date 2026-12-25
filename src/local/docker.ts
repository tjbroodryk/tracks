import { createHash } from "node:crypto";
import { CLI_NAME } from "../constants";
import { pluginFor } from "../plugins";
import type { Output } from "../scanner/connection";

const READY_TIMEOUT_MS = 60_000;

export type Outputs = Partial<Record<Output, string>>;

export interface Database {
  outputs: Outputs;
  /** False if it was already running, in which case it is not ours to stop. */
  started: boolean;
  /** True the first time, when it has no tables yet. */
  created: boolean;
  container: string;
}

export class DockerError extends Error {}

async function docker(...args: string[]): Promise<string> {
  let child;
  try {
    child = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  } catch {
    throw new DockerError("Docker is not installed. Install it from https://docs.docker.com/get-docker/ and try again.");
  }
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code === 0) return out.trim();
  if (/cannot connect to the docker daemon|is the docker daemon running/i.test(err)) throw new DockerError("Docker is not running. Start it and try again.");
  throw new DockerError(err.trim() || `docker ${args[0]} failed`);
}

/** One set of containers per project folder, so that two checkouts never share data by accident. */
export const projectId = (root: string) => createHash("sha256").update(root).digest("hex").slice(0, 10);
export const containerName = (root: string, resource: string) => `${CLI_NAME}-${projectId(root)}-${resource}`;

/**
 * Starts a database, or finds the one this project already has. Its data is in a named volume, which this tool never
 * deletes. It listens on this machine only, on a port Docker picks.
 */
export async function startDatabase(root: string, name: string, type: string): Promise<Database> {
  const plugin = pluginFor(type);
  if (!plugin?.recipe) throw new DockerError(`No plugin knows how to run "${type}".`);
  const { recipe } = plugin;
  const container = containerName(root, name);
  const label = `${CLI_NAME}.project=${projectId(root)}`;

  const [state, owner, image] = (await docker("inspect", "--format", `{{.State.Status}}|{{index .Config.Labels "${CLI_NAME}.project"}}|{{index .Config.Labels "${CLI_NAME}.image"}}`, container).catch((error: Error) => {
    if (/no such (object|container)/i.test(error.message)) return "";
    throw error;
  })).split("|");
  if (state && owner !== projectId(root)) throw new DockerError(`A container called ${container} exists, but this tool did not make it. Rename or remove it first.`);
  if (state && image !== recipe.image) throw new DockerError(`${container} runs ${image}, not ${recipe.image}. Its data may need moving first, so it was left alone.`);

  const started = state !== "running";
  if (!state) {
    const env = Object.entries(recipe.env ?? {}).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
    await docker("run", "-d", "--name", container, "--label", label, "--label", `${CLI_NAME}.image=${recipe.image}`, "-p", `127.0.0.1::${recipe.port}`, "-v", `${container}:${recipe.data}`, ...env, recipe.image, ...(recipe.command ?? []));
  } else if (started) await docker("start", container);

  await untilReady(container, recipe.ready);
  const port = /:(\d+)$/m.exec(await docker("port", container, `${recipe.port}/tcp`))?.[1];
  if (!port) throw new DockerError(`Docker did not say which port ${container} is on.`);
  const parts = { host: "127.0.0.1", port, user: recipe.user ?? "", password: recipe.password ?? "", database: recipe.database ?? "" };
  const url = recipe.url.replace(/\{(\w+)\}/g, (_, key: keyof typeof parts) => parts[key]);
  return { outputs: { ...parts, url }, started, created: !state, container };
}

async function untilReady(container: string, command: string[]): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let last = "";
  while (Date.now() < deadline) {
    try {
      await docker("exec", container, ...command);
      return;
    } catch (error) {
      last = (error as Error).message;
      await Bun.sleep(250);
    }
  }
  throw new DockerError(`${container} did not become ready in ${READY_TIMEOUT_MS / 1000}s: ${last}`);
}

export const stopDatabase = (container: string) => docker("stop", "--time", "10", container);
