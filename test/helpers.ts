import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scan } from "../src/scan";
import type { ScanResult } from "../src/scanner/types";

/** Scans a small app given as file contents. A package.json that starts src/index.ts is added if there is none. */
export function scanFiles(files: Record<string, string>): ScanResult {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "scan-")));
  try {
    const all = { "package.json": JSON.stringify({ name: "app", scripts: { start: "node dist/index.js" } }), ...files };
    for (const [path, text] of Object.entries(all)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    return scan(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const scanCode = (code: string) => scanFiles({ "src/index.ts": code });

/** "postgres high DATABASE_URL" for each resource, in a fixed order. */
export const resources = (result: ScanResult) => result.resources.map((item) => [item.type, item.confidence, ...item.envs].join(" ")).sort();
export const services = (result: ScanResult) => result.services.map((item) => [item.kind, item.entry, item.framework, ...item.portEnvs].join(" ")).sort();
