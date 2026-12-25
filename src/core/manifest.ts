import { OUTPUTS, type Output, type Part } from "../scanner/connection";
import type { Connection, Network } from "./environment";
import type { ResourceFinding, ScanResult, ServiceFinding, SettingFinding } from "../scanner/types";
import { pluginFor } from "../plugins";

/**
 * `from` points at a resource output, such as "db.url". `secret` marks a value the user supplies. `optional` marks one
 * the code reads but starts without, which will have no value. `publicUrl` is the service's own address on the internet,
 * which nobody knows until the host gives it one. Never a value.
 */
export type EnvSource = { from: string; byHand?: true } | { secret: true } | { port: true } | { optional: true } | { publicUrl: true };

export interface Service {
  entry: string;
  kind: "web" | "worker";
  alwaysOn: boolean;
  env: Record<string, EnvSource>;
  /** A command that updates the database, run before each new version starts. Only the user sets it, because it changes data. */
  migrate?: string;
  /** The user added it. The scanner may not see it, so a scan never orphans it. */
  byHand?: true;
  orphaned?: true;
}

export interface Resource {
  type: string;
  mode: "managed" | "external";
  /** Differences for one environment, such as a Redis that is local in development and yours in production. */
  environments?: Record<string, { mode?: Resource["mode"]; network?: Network } & Connection>;
  /** Where it was found, or "by hand" if the user added it. */
  foundAt: string;
  /** The code no longer uses it. It is kept, because removing code must never delete data. */
  orphaned?: true;
  /**
   * The variables that point at it, when no service here records them: it is orphaned, or no service was found that uses
   * it. Without these, the next scan could not tell that it is the same database.
   */
  wasIn?: string[];
}

export interface Manifest {
  version: 1;
  /** Used to name things in the cloud. The folder name is used when it is left out. */
  name?: string;
  /** Where `plan` and `deploy` put it. */
  target?: string;
  gcp?: { project?: string; region?: string };
  /** `project` is the ID of the Railway project to deploy to. `region` is where Railway keeps buckets. */
  railway?: { project?: string; region?: string };
  services: Record<string, Service>;
  resources: Record<string, Resource>;
  /** Findings the user said no to, so that they are not asked again. */
  declined: string[];
  /** Gaps in the scan that the user has been shown. */
  reviewed: string[];
}

export const emptyManifest = (): Manifest => ({ version: 1, services: {}, resources: {}, declined: [], reviewed: [] });

/** Names a finding by what it is, not by its line, so that an answer still holds after the file is edited. */
export const serviceKey = (service: ServiceFinding) => `${service.kind} ${service.entry}`;
export const resourceKey = (resource: ResourceFinding) => `${resource.type} ${resource.envs.join(",") || resource.sites[0]?.file}`;

/** What the user described by hand, for something the scanner could not trace. */
export interface ByHand {
  resources?: { type: string; envs: Record<string, Part>; usedBy: string[] }[];
  services?: { entry: string; kind: Service["kind"] }[];
  /** Variables the code starts without, but that the user says it needs. */
  settings?: string[];
  /** Variables that hold the app's own public address. */
  publicUrls?: string[];
}

/** One the code starts without and has no value of its own for, so only the user knows if it matters. */
export const isOptional = (setting: SettingFinding) => !setting.required && !setting.fallback;
export const optionalKey = (name: string) => `optional ${name}`;

/** What to do with a finding: give it its own resource, link it to the one another finding has, or leave it out. */
export type Answer = "yes" | "no" | { sameAs: string };

const at = (finding: { sites: { file: string; line: number }[] }) => `${finding.sites[0]?.file}:${finding.sites[0]?.line}`;
const targetOf = (source: EnvSource | undefined) => (source && "from" in source ? source.from.split(".")[0]! : undefined);

/** The name a finding already has in the manifest, if any. */
export function nameOf(manifest: Manifest, finding: ResourceFinding): string | undefined {
  return nameByVariables(manifest, finding.type, finding.envs) ?? (finding.envs.length === 0 ? nameBySite(manifest, finding) : undefined);
}

function nameByVariables({ services, resources }: Manifest, type: string, envs: string[]): string | undefined {
  const linked = Object.values(services).flatMap((service) => envs.map((name) => targetOf(service.env[name]))).find((name) => name && resources[name]?.type === type);
  return linked ?? Object.entries(resources).find(([, item]) => item.type === type && item.wasIn?.some((name) => envs.includes(name)))?.[0];
}

/** Only for a finding with no variables. With them the file is not enough: two databases are often opened in one file. */
function nameBySite({ resources }: Manifest, finding: ResourceFinding): string | undefined {
  const files = new Set(finding.sites.map((site) => site.file));
  return Object.entries(resources).find(([, item]) => item.type === finding.type && files.has(item.foundAt.replace(/:\d+$/, "")))?.[0];
}

/** The answer already given for a finding, or undefined if it is new. */
export function previousAnswer(manifest: Manifest, finding: ServiceFinding | ResourceFinding): Answer | undefined {
  if ("kind" in finding) {
    if (manifest.declined.includes(serviceKey(finding))) return "no";
    return Object.values(manifest.services).some((service) => service.entry === finding.entry) ? "yes" : undefined;
  }
  if (manifest.declined.includes(resourceKey(finding))) return "no";
  return nameOf(manifest, finding) ? "yes" : undefined;
}

/**
 * Brings a manifest up to date with a scan. Names, modes and anything else the user set are kept, and whatever is no
 * longer found is marked orphaned, never removed. A finding with no answer is left out.
 */
export function updateManifest(previous: Manifest, scan: ScanResult, answers: Map<string, Answer>, byHand: ByHand = {}): Manifest {
  const services: Manifest["services"] = {};
  const resources: Manifest["resources"] = {};
  const declined = new Set(previous.declined);
  const names = new Map<string, string>();
  const live = <T extends { orphaned?: true; wasIn?: string[] }>({ orphaned, wasIn, ...item }: T) => item as T;

  for (const [key, answer] of answers) if (answer === "no") declined.add(key); else declined.delete(key);
  const included = (key: string) => answers.has(key) && answers.get(key) !== "no";

  const freshName = (type: string) => {
    const base = pluginFor(type)?.resource.name ?? type;
    // Never reuse the name of something orphaned: that would attach new code to old data.
    for (let i = 1; ; i++) {
      const name = i === 1 ? base : `${base}${i}`;
      if (!resources[name] && !previous.resources[name]) return name;
    }
  };
  for (const finding of scan.resources) {
    const key = resourceKey(finding);
    const answer = answers.get(key);
    if (!included(key) || typeof answer === "object") continue;
    const name = nameOf(previous, finding) ?? freshName(finding.type);
    names.set(key, name);
    resources[name] ??= { ...live(previous.resources[name] ?? { type: finding.type, mode: "managed", foundAt: "" }), foundAt: previous.resources[name]?.foundAt === "by hand" ? "by hand" : at(finding) };
  }
  for (const [key, answer] of answers) if (typeof answer === "object") {
    const target = names.get(answer.sameAs);
    if (target) names.set(key, target);
    // With no variable there is nothing to link, so remember the answer another way.
    if (scan.resources.some((item) => resourceKey(item) === key && item.envs.length === 0)) declined.add(key);
  }

  const settingsOf = (entry: string, old: Service["env"] = {}): Service["env"] => Object.fromEntries(scan.settings.flatMap((item): [string, EnvSource][] => {
    if (!item.usedBy.includes(entry)) return [];
    const before = old[item.name];
    if (byHand.publicUrls?.includes(item.name) || (before && "publicUrl" in before)) return [[item.name, { publicUrl: true }]];
    if (item.required || byHand.settings?.includes(item.name) || (before && "secret" in before)) return [[item.name, { secret: true }]];
    return isOptional(item) ? [[item.name, { optional: true }]] : [];
  }));
  const accepted = scan.services.filter((item) => included(serviceKey(item)));
  for (const [finding, name] of uniqueNames(accepted, previous)) {
    const env = settingsOf(finding.entry, previous.services[name]?.env);
    for (const port of finding.portEnvs) env[port] = { port: true };
    services[name] = { ...live(previous.services[name] ?? { entry: finding.entry, kind: finding.kind, alwaysOn: true, env }), entry: finding.entry, kind: finding.kind, env };
  }
  const added = [...Object.entries(previous.services).flatMap(([, item]) => (item.byHand ? [item] : [])), ...(byHand.services ?? [])];
  for (const { entry, kind } of added) {
    if (Object.values(services).some((service) => service.entry === entry)) continue;
    const old = Object.entries(previous.services).find(([, service]) => service.entry === entry);
    const name = old?.[0] ?? freeServiceName(entry, kind, (item) => !!services[item] || !!previous.services[item]);
    services[name] = { ...(old ? live(old[1]) : { entry, kind, alwaysOn: true }), byHand: true, env: settingsOf(entry, old?.[1].env) };
    if (kind === "web") services[name]!.env.PORT = { port: true };
  }

  for (const [name, service] of Object.entries(services)) {
    for (const finding of scan.resources) {
      const target = names.get(resourceKey(finding));
      if (!target || !finding.usedBy.includes(service.entry)) continue;
      const fillable = Object.values(finding.parts).some((part) => part === "url" || part === "host");
      for (const [variable, part] of Object.entries(finding.parts)) {
        if (part !== "file" && part !== "other") service.env[variable] = { from: `${target}.${part}` };
        // A password file or a list of cluster nodes is usually an alternative to the address, so it is only asked for when it is all there is.
        else if (!fillable) service.env[variable] = { secret: true };
      }
    }
    for (const [variable, source] of Object.entries(previous.services[name]?.env ?? {})) if ("from" in source && source.byHand) service.env[variable] = source;
  }

  for (const item of byHand.resources ?? []) {
    // Prefer a database that was found but has nothing pointing at it, because that is most likely the one described.
    const linked = new Set(Object.values(services).flatMap((service) => Object.values(service.env).map(targetOf)));
    const waiting = Object.entries(resources).find(([name, resource]) => resource.type === item.type && !linked.has(name))?.[0];
    const name = nameByVariables(previous, item.type, Object.keys(item.envs)) ?? waiting ?? freshName(item.type);
    resources[name] ??= { ...live(previous.resources[name] ?? { type: item.type, mode: "managed", foundAt: "" }), foundAt: "by hand" };
    for (const service of Object.values(services)) if (item.usedBy.includes(service.entry)) for (const [variable, part] of Object.entries(item.envs)) service.env[variable] = { from: `${name}.${part}`, byHand: true };
  }

  for (const finding of scan.resources) {
    const name = names.get(resourceKey(finding));
    if (!name) continue;
    const recorded = new Set(Object.values(services).flatMap((service) => Object.entries(service.env).flatMap(([variable, source]) => (targetOf(source) === name ? [variable] : []))));
    const unrecorded = finding.envs.filter((variable) => !recorded.has(variable));
    if (recorded.size === 0 && unrecorded.length > 0) resources[name]!.wasIn = unique([...(resources[name]!.wasIn ?? []), ...unrecorded]).sort();
  }
  for (const [name, resource] of Object.entries(previous.resources)) {
    if (resources[name]) continue;
    const wasIn = resource.wasIn ?? unique(Object.values(previous.services).flatMap((service) => Object.entries(service.env).flatMap(([variable, source]) => (targetOf(source) === name ? [variable] : []))));
    resources[name] = resource.foundAt === "by hand" ? resource : { ...resource, orphaned: true, wasIn };
  }
  for (const [name, service] of Object.entries(previous.services)) services[name] ??= { ...service, orphaned: true };
  const { version: _, ...rest } = previous;
  return { version: 1, ...rest, services: sorted(services), resources: sorted(resources), declined: [...declined].sort(), reviewed: unique([...previous.reviewed, ...scan.warnings.map(gapKey), ...Object.values(services).flatMap((service) => Object.entries(service.env).flatMap(([variable, source]) => ("optional" in source ? [optionalKey(variable)] : [])))]).sort() };
}

/** A gap without its line numbers, so that it is not shown again just because the file was edited. */
export const gapKey = (warning: string) => warning.replace(/:\d+/g, "");

const unique = <T>(items: T[]) => [...new Set(items)];

/** Uses the workspace folder as a name (apps/api becomes "api"), and the file name when that is taken. */
function uniqueNames(findings: ServiceFinding[], previous: Manifest): Map<ServiceFinding, string> {
  const names = new Map<ServiceFinding, string>();
  const taken = new Set<string>();
  for (const finding of findings) {
    const old = Object.entries(previous.services).find(([, service]) => service.entry === finding.entry)?.[0];
    if (old) names.set(finding, old), taken.add(old);
  }
  for (const finding of findings) {
    if (names.has(finding)) continue;
    const name = freeServiceName(finding.entry, finding.kind, (item) => taken.has(item) || previous.services[item] !== undefined);
    names.set(finding, name);
    taken.add(name);
  }
  return names;
}

function freeServiceName(entry: string, kind: Service["kind"], used: (name: string) => boolean): string {
  const parts = entry.replace(/\.[^.]+$/, "").split("/");
  const base = parts.find((part) => !/^(src|lib|server|apps|packages|services|index|main|app)$/.test(part)) ?? kind;
  for (let i = 1; ; i++) {
    const name = i === 1 ? base : `${base}${i}`;
    if (!used(name)) return name;
  }
}

const sorted = <T>(record: Record<string, T>) => Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));

/** Checks a manifest read from disk. People edit it by hand, so each problem says where it is. */
export function parseManifest(text: string): { manifest: Manifest } | { problems: string[] } {
  let value: any;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { problems: [`It is not valid JSON: ${(error as Error).message}`] };
  }
  const isRecord = (item: unknown): item is Record<string, any> => !!item && typeof item === "object" && !Array.isArray(item);
  if (!isRecord(value)) return { problems: ["It should be an object."] };
  const problems: string[] = [];
  if (value.version !== 1) problems.push(`version should be 1, not ${JSON.stringify(value.version)}.`);
  for (const key of ["services", "resources"]) if (!isRecord(value[key])) problems.push(`${key} should be an object.`);
  if (problems.length > 0) return { problems };

  for (const [name, item] of Object.entries<any>(value.resources)) {
    if (!isRecord(item) || typeof item.type !== "string") problems.push(`resources.${name} needs a type.`);
    else if (!pluginFor(item.type)) problems.push(`resources.${name} has type "${item.type}", which no plugin provides.`);
    if (!["managed", "external"].includes(item?.mode)) problems.push(`resources.${name}.mode should be "managed" or "external".`);
    for (const [environment, given] of Object.entries<any>(isRecord(item?.environments) ? item.environments : {})) {
      if (given?.mode !== undefined && !["managed", "external"].includes(given.mode)) problems.push(`resources.${name}.environments.${environment}.mode should be "managed" or "external".`);
      for (const part of OUTPUTS) if (given?.[part] !== undefined && !/^[A-Za-z_]\w*$/.test(given[part]?.secret ?? "")) problems.push(`resources.${name}.environments.${environment}.${part} should be { "secret": "NAME" }. Never put a value here.`);
    }
  }
  for (const [name, item] of Object.entries<any>(value.services)) {
    if (!isRecord(item) || typeof item.entry !== "string") problems.push(`services.${name} needs an entry file.`);
    if (!["web", "worker"].includes(item?.kind)) problems.push(`services.${name}.kind should be "web" or "worker".`);
    if (item?.migrate !== undefined && (typeof item.migrate !== "string" || !item.migrate.trim())) problems.push(`services.${name}.migrate should be a command, such as "npm run db:migrate".`);
    for (const [variable, source] of Object.entries<any>(isRecord(item?.env) ? item.env : {})) {
      const where = `services.${name}.env.${variable}`;
      if (!isRecord(source) || !("from" in source || source.secret === true || source.port === true || source.optional === true || source.publicUrl === true)) problems.push(`${where} should be { "from": "db.url" }, { "secret": true }, { "port": true }, { "publicUrl": true } or { "optional": true }. Never put a value here.`);
      else if ("from" in source) {
        const [target, part] = String(source.from).split(".");
        if (!value.resources[target!]) problems.push(`${where} points at "${target}", which is not in resources.`);
        else if (!OUTPUTS.includes(part as Output)) problems.push(`${where} asks for "${part}", which is not something a resource provides.`);
      }
    }
  }
  return problems.length > 0 ? { problems } : { manifest: { ...value, declined: value.declined ?? [], reviewed: value.reviewed ?? [] } as Manifest };
}
