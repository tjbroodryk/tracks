import { join } from "node:path";
import type { Answer, Manifest } from "../core/manifest";
import { gapKey, isOptional, optionalKey, previousAnswer, resourceKey, serviceKey } from "../core/manifest";
import { readText } from "../scanner/files";
import type { ResourceFinding, ScanResult, ServiceFinding, SettingFinding, Site } from "../scanner/types";

export type Finding = ServiceFinding | ResourceFinding;
export const isService = (finding: Finding): finding is ServiceFinding => "kind" in finding;
export const keyOf = (finding: Finding) => (isService(finding) ? serviceKey(finding) : resourceKey(finding));
export const where = ({ sites: [site] }: { sites: Site[] }) => (site ? `${site.file}:${site.line}` : "");

export function describe(finding: Finding): { name: string; detail: string } {
  if (isService(finding)) return { name: finding.kind === "web" ? "web service" : "worker", detail: `${finding.framework}${finding.portEnvs.length ? `, listens on ${finding.portEnvs.join(", ")}` : ""}` };
  return { name: finding.type, detail: `${finding.sites[0]?.via}, ${finding.envs.length ? `connects with ${finding.envs.join(", ")}` : "address not traced"}` };
}

export const line = (finding: Finding) => {
  const { name, detail } = describe(finding);
  return `${name.padEnd(13)} ${where(finding)}   ${detail}${finding.confidence === "high" ? "" : "  (not sure)"}`;
};

/** A few lines of code around a finding, with the line itself marked. */
export function evidence(root: string, { file, line: at }: Site): string {
  const lines = (readText(join(root, file)) ?? "").split("\n");
  const from = Math.max(0, at - 3);
  return [`${file}:${at}`, ...lines.slice(from, at + 2).map((text, index) => `${from + index + 1 === at ? ">" : " "} ${String(from + index + 1).padStart(4)}  ${text.slice(0, 110)}`)].join("\n");
}

/** The first few of a long list, and how many more there are. */
export const some = (items: string[], most: number, between: string) => [...items.slice(0, most), ...(items.length > most ? [`and ${items.length - most} more`] : [])].join(between);

export interface Open {
  /** Answers that need no question: given before, or nothing has changed. */
  answers: Map<string, Answer>;
  clear: Finding[];
  unsure: Finding[];
  /** Things the scanner could not follow that the user has not seen yet. */
  gaps: string[];
  /** Variables the code starts without that the user has not been asked about. The likely secrets come first. */
  optional: SettingFinding[];
}

/** Splits a scan into what is settled and what still needs the user. */
export function openQuestions(manifest: Manifest, scan: ScanResult): Open {
  const open: Open = { answers: new Map(), clear: [], unsure: [], gaps: scan.warnings.filter((item) => !manifest.reviewed.includes(gapKey(item))), optional: [] };
  const needed = new Set(Object.values(manifest.services).flatMap((service) => Object.entries(service.env).flatMap(([name, source]) => ("secret" in source || "publicUrl" in source ? [name] : []))));
  const likely = (item: SettingFinding) => Number(/SECRET|TOKEN|PASS|KEY|BUCKET|CREDENTIAL|DSN/.test(item.name));
  open.optional = scan.settings.filter((item) => isOptional(item) && !needed.has(item.name) && !manifest.reviewed.includes(optionalKey(item.name))).sort((a, b) => likely(b) - likely(a));
  for (const finding of [...scan.services, ...scan.resources]) {
    const answer = previousAnswer(manifest, finding);
    if (answer) open.answers.set(keyOf(finding), answer);
    else (finding.confidence === "high" ? open.clear : open.unsure).push(finding);
  }
  return open;
}
