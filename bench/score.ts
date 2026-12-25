import type { Confidence, ScanResult, Site } from "../src/scanner/types";
import { isBucket } from "../src/plugins";
import type { Item, Label, Outcome } from "./types";

const outcomeFor = (confidence: Confidence): Outcome => (confidence === "high" ? "found" : "asked");
const extraOutcome = (confidence: Confidence): Outcome => (confidence === "high" ? "invented" : "wrong-question");
const at = (sites: Site[]) => sites.map((site) => `${site.file}:${site.line}`).join(", ");
const list = (names: string[]) => names.join(", ") || "none";

function compareEnvs(expected: string[], actual: string[]): { right: boolean; text: string } {
  const missing = expected.filter((name) => !actual.includes(name));
  const extra = actual.filter((name) => !expected.includes(name));
  const parts = [missing.length ? `missing ${list(missing)}` : "", extra.length ? `extra ${list(extra)}` : ""].filter(Boolean);
  return { right: parts.length === 0, text: parts.length ? `variables: ${parts.join("; ")}` : "" };
}

function pointsAt(evidence: string[], sites: Site[]): boolean {
  const files = new Set(evidence.map((item) => item.replace(/:\d+(-\d+)?$/, "")));
  return sites.some((site) => files.has(site.file));
}

/** Labels give a phase to what the scanner did not cover at first. These have been added since. */
const NOW_COVERED = /^(bun|nestjs|prisma|typeorm|@nestjs\/bull(mq)?|@nestjs-modules\/ioredis|@(liaoliaots|songkeys)\/nestjs-redis|@keyv\/redis|cache-manager-(redis-store|redis-yet|ioredis-yet))$/;
const isLater = (phase: number, library: string) => phase > 0 && !NOW_COVERED.test(library.toLowerCase());

/** Compares one scan with its hand-written label. Every label and every finding ends up in exactly one item. */
export function score(label: Label, result: ScanResult): Item[] {
  const items: Item[] = [];

  // Resources match on type plus a shared variable, or on the file when one side has no variable to compare. Try the closest matches first so that two databases do not swap.
  const pairs = label.resources.flatMap((expected) =>
    result.resources
      .filter((actual) => actual.type === expected.type)
      .map((actual) => ({ expected, actual, shared: expected.envs.filter((name) => actual.envs.includes(name)).length }))
      .filter(({ expected, actual, shared }) => shared > 0 || ((expected.envs.length === 0 || actual.envs.length === 0) && pointsAt(expected.evidence, actual.sites))),
  );
  // When one database was reported twice, the certain finding is the match and the question is the extra.
  const certain = (pair: (typeof pairs)[number]) => Number(pair.shared > 0 && pair.actual.confidence === "high");
  pairs.sort((a, b) => certain(b) - certain(a) || b.shared - a.shared || a.expected.phase - b.expected.phase);
  const matched = new Map<Label["resources"][number], ScanResult["resources"][number]>();
  const taken = new Set<ScanResult["resources"][number]>();
  for (const { expected, actual } of pairs) {
    if (matched.has(expected) || taken.has(actual)) continue;
    matched.set(expected, actual);
    taken.add(actual);
  }
  for (const expected of label.resources) {
    const actual = matched.get(expected);
    const id = `${expected.type} ${expected.envs[0] ?? "(no variable)"}`;
    if (isLater(expected.phase, expected.client)) items.push({ id, group: "resource", outcome: "later", detail: `${expected.client}, phase ${expected.phase}` });
    else if (!actual) items.push({ id, group: "resource", outcome: "missed", detail: `${expected.client} at ${expected.evidence.join(", ")}` });
    else {
      const envs = compareEnvs(expected.envs, actual.envs);
      items.push({ id, group: "resource", outcome: outcomeFor(actual.confidence), envsRight: envs.right, placeRight: pointsAt(expected.evidence, actual.sites), detail: envs.text });
    }
  }
  for (const actual of result.resources)
    if (isBucket(actual.type)) {
      if (!label.other.some((item) => item.type === actual.type)) items.push({ id: actual.type, group: "bucket", outcome: extraOutcome(actual.confidence), detail: `${list(actual.envs)} at ${at(actual.sites)}` });
    } else if (!taken.has(actual)) items.push({ id: `${actual.type} ${actual.envs[0] ?? "(no variable)"}`, group: "resource", outcome: extraOutcome(actual.confidence), detail: `${list(actual.envs)} at ${at(actual.sites)}` });

  // Labels list buckets under "other", by type and place only, so there are no variables to compare.
  const buckets = new Set(label.other.map((item) => item.type).filter(isBucket));
  for (const type of buckets) {
    const evidence = label.other.filter((item) => item.type === type).flatMap((item) => item.evidence);
    const actual = result.resources.find((item) => item.type === type);
    if (actual) items.push({ id: type, group: "bucket", outcome: outcomeFor(actual.confidence), placeRight: pointsAt(evidence, actual.sites), detail: list(actual.envs) });
    else items.push({ id: type, group: "bucket", outcome: "missed", detail: evidence.join(", ") });
  }

  const seen = new Set<ScanResult["services"][number]>();
  for (const expected of label.services) {
    const actual = result.services.find((item) => item.entry === expected.entry || (expected.framework === "nestjs" && item.sites.some((site) => site.file === expected.entry)) || (expected.phase > 0 && item.entry.startsWith(`${expected.entry}/`)));
    const id = `${expected.kind} ${expected.entry}`;
    if (actual) seen.add(actual);
    if (isLater(expected.phase, expected.framework)) items.push({ id, group: "service", outcome: "later", detail: `${expected.framework}, phase ${expected.phase}` });
    else if (!actual || actual.kind !== expected.kind) items.push({ id, group: "service", outcome: "missed", detail: `${expected.framework} at ${expected.evidence.join(", ")}${actual ? `, but reported as ${actual.kind}` : ""}` });
    else {
      const envs = compareEnvs(expected.portEnvs, actual.portEnvs);
      const framework = expected.kind === "web" && expected.framework !== actual.framework ? `framework: ${actual.framework}, not ${expected.framework}` : "";
      items.push({ id, group: "service", outcome: outcomeFor(actual.confidence), envsRight: envs.right && !framework, placeRight: pointsAt(expected.evidence, actual.sites), detail: [envs.text, framework].filter(Boolean).join("; ") });
    }
  }
  for (const actual of result.services)
    if (!seen.has(actual)) items.push({ id: `${actual.kind} ${actual.entry}`, group: "service", outcome: extraOutcome(actual.confidence), detail: `${actual.framework} at ${at(actual.sites)}` });
  return items;
}

export interface Totals {
  expected: number;
  found: number;
  asked: number;
  missed: number;
  invented: number;
  wrongQuestions: number;
  envsRight: number;
  placeRight: number;
}

export function total(items: Item[]): Totals {
  const count = (outcome: Outcome) => items.filter((item) => item.outcome === outcome).length;
  const [found, asked, missed] = [count("found"), count("asked"), count("missed")];
  return {
    expected: found + asked + missed,
    found,
    asked,
    missed,
    invented: count("invented"),
    wrongQuestions: count("wrong-question"),
    envsRight: items.filter((item) => item.envsRight).length,
    placeRight: items.filter((item) => item.placeRight).length,
  };
}

const RANK: Record<Outcome, number> = { found: 2, asked: 1, missed: 0, later: 0, "wrong-question": -1, invented: -2 };

/** Lists every item that got better or worse, so a gain in one app cannot hide a loss in another. */
export function compare(before: Item[], after: Item[]): { worse: string[]; better: string[] } {
  const changes = { worse: [] as string[], better: [] as string[] };
  const key = (item: Item) => `${item.group} ${item.id}`;
  const old = new Map(before.map((item) => [key(item), item]));
  const now = new Map(after.map((item) => [key(item), item]));
  for (const id of new Set([...old.keys(), ...now.keys()])) {
    const [a, b] = [old.get(id), now.get(id)];
    const change = (b ? RANK[b.outcome] : 0) - (a ? RANK[a.outcome] : 0);
    const text = `${id}: ${a?.outcome ?? "absent"} -> ${b?.outcome ?? "absent"}`;
    if (change < 0) changes.worse.push(text);
    else if (change > 0) changes.better.push(text);
    for (const field of ["envsRight", "placeRight"] as const) {
      if (a?.[field] === undefined || b?.[field] === undefined || a[field] === b[field]) continue;
      const what = field === "envsRight" ? "variables" : "location";
      (b[field] ? changes.better : changes.worse).push(`${id}: ${what} now ${b[field] ? "right" : "wrong"}${b.detail ? ` (${b.detail})` : ""}`);
    }
  }
  return changes;
}
