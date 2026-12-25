import type { Output } from "../scanner/connection";
import type { Manifest, Resource } from "./manifest";

/** Where a user-supplied resource's connection details are kept. Each one names a secret, never its value. */
export type Connection = Partial<Record<Output, { secret: string }>>;
export interface Network { vpc: string; subnet?: string }

export type ResolvedResource = Pick<Resource, "type" | "orphaned"> & Connection & { mode: Resource["mode"]; network?: Network };

/** A resource as it is in one environment: its own entry, with anything set for that environment on top. */
export function inEnvironment(manifest: Manifest, name: string, environment: string): ResolvedResource {
  const { environments, ...base } = manifest.resources[name]!;
  return { ...base, ...environments?.[environment] };
}

/** Which parts of a resource's address the app reads: just "url", or "host" and "port". */
export function partsUsed(manifest: Manifest, name: string): (keyof Connection)[] {
  const parts = Object.values(manifest.services).filter((service) => !service.orphaned).flatMap((service) => Object.values(service.env)).flatMap((source) => ("from" in source && source.from.split(".")[0] === name ? [source.from.split(".")[1] as keyof Connection] : []));
  return [...new Set(parts)].sort();
}
