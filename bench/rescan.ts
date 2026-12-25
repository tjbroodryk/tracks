import { emptyManifest, parseManifest, updateManifest, type Answer, type Manifest } from "../src/core/manifest";
import { isService, keyOf, openQuestions } from "../src/guide/describe";
import type { ScanResult } from "../src/scanner/types";

/** Answers whatever is still open: yes to databases, and yes or no to services. */
export function save(previous: Manifest, scan: ScanResult, services: "yes" | "no"): { manifest: Manifest; asked: number } {
  const open = openQuestions(previous, scan);
  const asked = [...open.clear, ...open.unsure];
  const answers = new Map<string, Answer>(open.answers);
  for (const finding of asked) answers.set(keyOf(finding), isService(finding) ? services : "yes");
  return { manifest: updateManifest(previous, scan, answers), asked: asked.length };
}

const same = (a: unknown, b: unknown) => Bun.deepEquals(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));

/** Scanning the same code again must ask nothing and change nothing. Otherwise an app could lose track of its data. */
export function rescanProblems(scan: ScanResult): string[] {
  const problems: string[] = [];
  for (const services of ["yes", "no"] as const) {
    const when = services === "yes" ? "" : " with its services left out";
    const first = save(emptyManifest(), scan, services).manifest;
    const parsed = parseManifest(JSON.stringify(first));
    if ("problems" in parsed) problems.push(`its own manifest is not valid${when}: ${parsed.problems[0]}`);
    const second = save(first, scan, services);
    if (second.asked > 0) problems.push(`a second scan asks ${second.asked} questions again${when}`);
    if (!same(second.manifest, first)) problems.push(`a second scan changes the manifest${when}: ${Object.keys(first.resources)} became ${Object.keys(second.manifest.resources)}`);

    const removed = save(first, { ...scan, services: [], resources: [] }, services).manifest;
    const lost = Object.keys(first.resources).filter((name) => !removed.resources[name]?.orphaned);
    if (lost.length > 0) problems.push(`removing the code does not keep ${lost}${when}`);
    const back = Object.keys(save(removed, scan, services).manifest.resources);
    if (!same(back, Object.keys(first.resources))) problems.push(`bringing the code back does not reattach its data${when}: ${Object.keys(first.resources)} became ${back}`);
  }
  return problems;
}
