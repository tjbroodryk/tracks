import { existsSync } from "node:fs";
import { relative, resolve } from "node:path";
import { updateManifest, type Answer, type ByHand, type Manifest } from "../core/manifest";
import { isBucket, plugins } from "../plugins";
import { bucketPartFromName, partFromName, type Part } from "../scanner/connection";
import type { ScanResult } from "../scanner/types";
import { describe, evidence, isService, keyOf, openQuestions, where, type Finding } from "./describe";
import type { Prompter } from "./prompter";

export type Rescan = (addedEntries: string[]) => ScanResult;

export const addedEntries = (manifest: Manifest) => Object.values(manifest.services).filter((item) => item.byHand).map((item) => item.entry);

/** Asks about whatever is new and returns the manifest to save. Throws Cancelled if the user backs out. */
export async function review(root: string, previous: Manifest, first: ScanResult, rescan: Rescan, ask: Prompter, addMore = false): Promise<Manifest> {
  let scan = first;
  const byHand = { services: [] as NonNullable<ByHand["services"]>, resources: [] as NonNullable<ByHand["resources"]>, settings: [] as string[], publicUrls: [] as string[] };
  const answers = new Map<string, Answer>();

  const settle = async () => {
    const open = openQuestions(previous, scan);
    for (const [key, answer] of open.answers) answers.set(key, answer);
    const clear = open.clear.filter((item) => !answers.has(keyOf(item)));
    if (clear.length > 0) {
      const options = clear.map((item) => ({ value: keyOf(item), label: `${describe(item).name.padEnd(12)} ${describe(item).detail}`, hint: where(item) }));
      const kept = await ask.multiselect("Here is what your app needs. Anything to leave out?", options, options.map((item) => item.value));
      for (const item of clear) answers.set(keyOf(item), kept.includes(keyOf(item)) ? "yes" : "no");
    }
    for (const item of open.unsure) if (!answers.has(keyOf(item))) answers.set(keyOf(item), await askAbout(root, item, scan, answers, ask));
  };
  await settle();

  const { gaps } = openQuestions(previous, scan);
  const nothingToRun = scan.services.length === 0 && addedEntries(previous).length === 0;
  if (gaps.length > 0) ask.note(gaps.map((gap) => `• ${gap}`).join("\n"), "The scanner could not follow these");
  if (nothingToRun) ask.info("No web service or worker was found.");
  while (gaps.length > 0 || nothingToRun || addMore) {
    const choice = await ask.select("Is anything missing from the list?", [
      { value: "done", label: "No, that is everything" },
      { value: "resource", label: "Add a database or bucket", hint: plugins.map((item) => item.resource.type).join(", ") },
      { value: "service", label: "Add a service", hint: "a web server or worker" },
    ]);
    if (choice === "done") break;
    if (choice === "service") {
      const path = await ask.text("Which file starts it?", (value) => (value && existsSync(resolve(root, value)) && !relative(root, resolve(root, value)).startsWith("..") ? undefined : "There is no such file in this project."), "src/worker.ts");
      const entry = relative(root, resolve(root, path));
      const kind = await ask.select("What is it?", [{ value: "web" as const, label: "A web service" }, { value: "worker" as const, label: "A worker that stays running" }]);
      byHand.services.push({ entry, kind });
      // Its own databases may only be reachable from this file.
      scan = rescan([...addedEntries(previous), ...byHand.services.map((item) => item.entry)]);
      await settle();
    } else {
      const type = await ask.select("Which kind?", plugins.map((item) => ({ value: item.resource.type, label: item.resource.type })));
      const text = await ask.text("Which environment variables hold its address?", (value) => (variables(value).length > 0 && variables(value).every((name) => /^[A-Za-z_]\w*$/.test(name)) ? undefined : "Give names only, separated by commas, such as DB_HOST, DB_PORT. Never a value."), isBucket(type) ? "S3_BUCKET, S3_ENDPOINT" : "DATABASE_URL");
      const names = variables(text);
      const envs = Object.fromEntries(names.map((name): [string, Part] => [name, isBucket(type) ? bucketPartFromName(type, name) : names.length === 1 && !/HOST/i.test(name) ? "url" : partFromName(name)]));
      const entries = [...new Set([...scan.services.filter((item) => answers.get(keyOf(item)) === "yes").map((item) => item.entry), ...addedEntries(previous), ...byHand.services.map((item) => item.entry)])];
      const usedBy = entries.length > 1 ? await ask.multiselect("Which services use it?", entries.map((value) => ({ value, label: value })), entries) : entries;
      byHand.resources.push({ type, envs, usedBy });
      ask.info(Object.entries(envs).map(([name, part]) => `${name} will hold its ${part}`).join("\n"));
    }
  }

  const running = new Set([...scan.services.filter((item) => typeof answers.get(keyOf(item)) === "string" && answers.get(keyOf(item)) !== "no").map((item) => item.entry), ...addedEntries(previous), ...byHand.services.map((item) => item.entry)]);
  const described = new Set(byHand.resources.flatMap((item) => Object.keys(item.envs)));
  const optional = openQuestions(previous, scan).optional.filter((item) => !described.has(item.name) && item.usedBy.some((entry) => running.has(entry)));
  if (optional.length > 0) byHand.settings = await ask.multiselect("Your code starts without these, so nothing would warn you if they were missing. Which must have a value once deployed?", optional.map((item) => ({ value: item.name, label: item.name, hint: where(item) })), []);
  // Only the host knows this address, so nobody should have to type it in. The name is a hint, never proof, so it is asked.
  const known = new Set(Object.values(previous.services).flatMap((service) => Object.keys(service.env)));
  const addresses = scan.settings.filter((item) => OWN_ADDRESS.test(item.name) && (item.required || byHand.settings.includes(item.name)) && !known.has(item.name) && !described.has(item.name) && item.usedBy.some((entry) => running.has(entry)));
  if (addresses.length > 0) byHand.publicUrls = await ask.multiselect("Do any of these hold this app's own public address? The host will fill those in.", addresses.map((item) => ({ value: item.name, label: item.name, hint: where(item) })), []);
  return updateManifest(previous, scan, answers, byHand);
}

const OWN_ADDRESS = /^((APP|SITE|WEB|WEBSITE|PUBLIC|BASE|SERVER|SERVICE|ROOT)_)+(URL|ORIGIN)$/;
const variables = (text: string) => text.split(/[\s,]+/).filter(Boolean);

async function askAbout(root: string, item: Finding, scan: ScanResult, answers: Map<string, Answer>, ask: Prompter): Promise<Answer> {
  // Only offer databases that are themselves staying.
  const others = isService(item) ? [] : scan.resources.filter((other) => other.type === item.type && other !== item && answers.get(keyOf(other)) === "yes");
  const options: { value: Answer | "show"; label: string }[] = isService(item)
    ? [{ value: "yes", label: "Yes, run it" }, { value: "no", label: "No, leave it out" }]
    : [
        ...others.map((other) => ({ value: { sameAs: keyOf(other) }, label: `The same ${isBucket(item.type) ? "bucket" : "database"} as ${other.envs.join(", ") || where(other)}` })),
        { value: "yes", label: others.length > 0 ? `A separate ${isBucket(item.type) ? "bucket" : "database"}` : "Yes, it needs one" },
        { value: "no", label: "Neither, leave it out" },
      ];
  const { name, detail } = describe(item);
  for (;;) {
    const answer = await ask.select(`${name}, ${detail} (${where(item)})\n${item.question ?? "Is this needed?"}`, [...options, { value: "show" as const, label: "Show me the code" }]);
    if (answer !== "show") return answer;
    ask.note(item.sites.slice(0, 3).map((site) => evidence(root, site)).join("\n\n"), "Where it was found");
  }
}
