import { parseEnv } from "node:util";
import { join } from "node:path";
import type { Manifest, Service } from "../core/manifest";
import { readText } from "../scanner/files";
import type { Outputs } from "./docker";

/** Values the developer already has: the shell first, then the .env files next to the service and at the root. */
export function ownValues(root: string, dir: string, shell: Record<string, string | undefined>): Record<string, string | undefined> {
  const files = [...new Set([join(root, ".env"), join(root, ".env.local"), join(dir, ".env"), join(dir, ".env.local")])];
  return { ...Object.assign({}, ...files.map((file) => parseEnv(readText(file) ?? ""))), ...shell };
}

export interface ServiceEnv {
  env: Record<string, string>;
  /** Variables the service needs that nothing supplies. */
  missing: string[];
}

/** Fills in a service's variables from the manifest. `ports` hands out a free port for each service that wants one. */
export async function serviceEnv(service: Service, manifest: Manifest, databases: Record<string, Outputs>, own: Record<string, string | undefined>, freePort: () => Promise<number>): Promise<ServiceEnv> {
  const env: Record<string, string> = {};
  const missing: string[] = [];
  const port = Object.entries(service.env).find(([, source]) => "port" in source)?.[0];
  for (const [name, source] of Object.entries(service.env)) {
    if ("from" in source) {
      const [target, part] = source.from.split(".") as [string, keyof Outputs];
      const value = manifest.resources[target]?.mode === "managed" ? databases[target]?.[part] : undefined;
      if (value !== undefined) {
        env[name] = value;
        continue;
      }
    } else if ("port" in source) {
      env[name] = own[name] ?? String(await freePort());
      continue;
    }
    if ("publicUrl" in source && !own[name] && port) continue;
    if (own[name] === undefined || own[name] === "") {
      if (!("optional" in source)) missing.push(name);
    }
    else env[name] = own[name];
  }
  // Filled in last, because it needs the port.
  for (const [name, source] of Object.entries(service.env)) if ("publicUrl" in source && !env[name] && port) env[name] = `http://localhost:${env[port]}`;
  return { env, missing };
}
