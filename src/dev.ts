import { dirname, join, relative, resolve } from "node:path";
import type { Manifest } from "./core/manifest";
import { runPlan } from "./local/command";
import { startDatabase, stopDatabase, type Database, type Outputs } from "./local/docker";
import { readJson } from "./scanner/files";
import { ownValues, serviceEnv } from "./local/env";
import { pluginFor } from "./plugins";

export interface DevOptions {
  log: (line: string) => void;
  /** Resolves when the user asks to stop. */
  stop: Promise<void>;
}

/** Starts the databases in the manifest, then every service, and stops what it started when they finish. */
export async function dev(root: string, manifest: Manifest, { log, stop }: DevOptions): Promise<number> {
  const services = Object.entries(manifest.services).filter(([, service]) => !service.orphaned);
  if (services.length === 0) {
    log("There are no services to run.");
    return 1;
  }
  const needed = new Set(services.flatMap(([, service]) => Object.values(service.env).flatMap((source) => ("from" in source ? [source.from.split(".")[0]!] : []))));
  const started: Database[] = [];
  const children: Bun.Subprocess[] = [];
  let empty = false;
  let stopping = false;

  const managed = Object.entries(manifest.resources).filter(([name, resource]) => resource.mode === "managed" && !resource.orphaned && needed.has(name));
  for (const [name, { type }] of managed) if (!pluginFor(type)?.recipe) log(`! ${type} "${name}" cannot run on this machine yet. The app will use whatever .env gives it, so check that is not a production bucket.`);

  try {
    const databases: Record<string, Outputs> = {};
    const results = await Promise.allSettled(
      managed
        .filter(([, resource]) => pluginFor(resource.type)?.recipe)
        .map(async ([name, resource]) => {
          const begun = performance.now();
          const database = await startDatabase(root, name, resource.type);
          if (database.started) started.push(database);
          databases[name] = database.outputs;
          if (database.created && resource.type === "postgres") empty = true;
          log(`✔ ${resource.type} "${name}" ${database.started ? `ready in ${((performance.now() - begun) / 1000).toFixed(1)}s` : "already running"}`);
        }),
    );
    // Wait for all of them before giving up, so that none is left running unnoticed.
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;

    const installed = new Set<string>();
    let nextPort = Number(process.env.PORT) || 3000;
    const freePort = async () => {
      while (!(await isFree(nextPort))) nextPort++;
      return nextPort++;
    };
    const plans = [];
    for (const [name, service] of services) {
      const plan = runPlan(root, service.entry);
      if (plan.install && !installed.has(plan.install.dir)) {
        installed.add(plan.install.dir);
        log(`Installing packages: ${plan.install.command.join(" ")}`);
        const code = await Bun.spawn(plan.install.command, { cwd: plan.install.dir, stdout: "inherit", stderr: "inherit" }).exited;
        if (code !== 0) throw new Error(`Installing packages failed with exit code ${code}.`);
      }
      const { env, missing } = await serviceEnv(service, manifest, databases, ownValues(root, dirname(resolve(root, service.entry)), process.env), freePort);
      if (missing.length > 0) log(`! ${name} has no value for ${missing.join(", ")}. Put ${missing.length > 1 ? "them" : "it"} in .env if it does not start.`);
      plans.push({ name, plan, env, port: Object.entries(service.env).find(([, source]) => "port" in source)?.[0] });
    }

    // Migrations change data, so they are pointed out and never run without being asked for.
    const migrations = [...new Set([root, ...plans.map(({ plan }) => plan.dir)])].flatMap((dir) => Object.keys(readJson(join(dir, "package.json"))?.scripts ?? {}).filter((name) => /migrat|db:push/.test(name)).map((name) => `"${name}" in ${relative(root, dir) || "the root"}`));
    if (empty && migrations.length > 0) {
      const urls = plans.flatMap(({ env }) => Object.entries(env)).filter(([, value]) => value.startsWith("postgres://")).map(([name, value]) => `${name}=${value}`);
      log(`! The new database has no tables yet. If the app does not create them, run its migration script while this is running: ${migrations.join(", ")}${urls.length > 0 ? `\n  with ${[...new Set(urls)].join(" ")}` : ""}`);
    }
    for (const { name, plan, env, port } of plans) {
      log(`▶ ${name}: ${plan.command.join(" ")}${port ? `  (http://localhost:${env[port]})` : ""}`);
      children.push(Bun.spawn(plan.command, { cwd: plan.dir, env: { ...process.env, ...env }, stdin: "ignore", stdout: "inherit", stderr: "inherit", detached: true }));
    }
    const first = await Promise.race([stop.then(() => "stopped" as const), ...children.map((child) => child.exited)]);
    stopping = true;
    return first === "stopped" ? 0 : first;
  } finally {
    await Promise.all(children.map(stopGroup));
    await Promise.all(started.map((database) => stopDatabase(database.container).catch((error: Error) => log(`! Could not stop ${database.container}: ${error.message}`))));
    if (started.length > 0) log(`${stopping ? "" : "Stopped early. "}Databases stopped. Their data is kept for next time.`);
  }
}

/**
 * Each service leads its own process group. `npm run dev` starts the real server as a grandchild, and stopping only
 * npm would leave that server holding its port.
 */
async function stopGroup({ pid }: Bun.Subprocess): Promise<void> {
  const signal = (name: NodeJS.Signals | 0) => {
    try {
      return process.kill(-pid, name);
    } catch {
      return false;
    }
  };
  signal("SIGTERM");
  for (let waited = 0; waited < 5000; waited += 50) {
    if (!signal(0)) return;
    await Bun.sleep(50);
  }
  signal("SIGKILL");
}

async function isFree(port: number): Promise<boolean> {
  for (const hostname of ["127.0.0.1", "0.0.0.0", "::"]) {
    try {
      const listener = Bun.listen({ hostname, port, socket: { data() {} } });
      listener.stop(true);
    } catch {
      return false;
    }
  }
  return true;
}
