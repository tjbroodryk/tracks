import { join } from "node:path";
import { rename } from "node:fs/promises";
import { MANIFEST_FILE } from "../constants";
import { readText } from "../scanner/files";
import { emptyManifest, parseManifest, type Manifest } from "./manifest";

export class ManifestError extends Error {}

/** Returns undefined when there is no manifest yet. A broken one is an error, never replaced. */
export function readManifest(root: string): Manifest | undefined {
  const text = readText(join(root, MANIFEST_FILE));
  if (text === undefined) return undefined;
  const result = parseManifest(text);
  if ("problems" in result) throw new ManifestError([`${MANIFEST_FILE} has problems. Nothing was changed.`, ...result.problems.map((item) => `  ${item}`)].join("\n"));
  return result.manifest;
}

export const readOrEmpty = (root: string) => readManifest(root) ?? emptyManifest();

/** Writes to a second file and swaps it in, so that a crash cannot leave half a manifest. */
export async function writeManifest(root: string, manifest: Manifest): Promise<boolean> {
  const path = join(root, MANIFEST_FILE);
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  if (readText(path) === text) return false;
  await Bun.write(`${path}.tmp`, text);
  await rename(`${path}.tmp`, path);
  return true;
}
