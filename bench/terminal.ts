/** Drives the guided flow in a real terminal, with real key presses. */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CLI_NAME, MANIFEST_FILE } from "../src/constants";

const CLI = resolve(import.meta.dir, "../src/cli.ts");
const [ENTER, DOWN, CTRL_C] = ["\r", "\x1b[B", "\x03"];
const APP = `import express from "express";
import { Pool } from "pg";
new Pool({ connectionString: process.env.DATABASE_URL });
new Pool({ connectionString: process.env.AUTH_URL });
express().listen(process.env.PORT);`;

/** Waits for each piece of text to appear, then presses the keys that go with it. */
async function drive(root: string, args: string[], steps: [text: string, keys: string][]): Promise<{ code: number; screen: string }> {
  let screen = "";
  const { CI: _, ...env } = process.env;
  const child = Bun.spawn(["bun", CLI, ...args, root], { env: { ...env, TERM: "xterm-256color" }, terminal: { cols: 110, rows: 50, data: (_terminal, data) => void (screen += new TextDecoder().decode(data)) } });
  let from = 0;
  for (const [text, keys] of steps) {
    const deadline = Date.now() + 10_000;
    while (!screen.slice(from).includes(text)) {
      if (Date.now() > deadline || child.exitCode !== null) {
        child.kill();
        throw new Error(`Never saw "${text}". The screen was:\n${Bun.stripANSI(screen)}`);
      }
      await Bun.sleep(20);
    }
    from = screen.length;
    await Bun.sleep(50);
    child.terminal!.write(keys);
  }
  const code = await Promise.race([child.exited, Bun.sleep(10_000).then(() => (child.kill(), -1))]);
  return { code, screen: Bun.stripANSI(screen) };
}

const root = realpathSync(mkdtempSync(join(tmpdir(), `${CLI_NAME}-terminal-`)));
const manifest = join(root, MANIFEST_FILE);
let failed = 0;
const expect = (what: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : `\n${detail}`}`);
};
try {
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "package.json"), `{ "scripts": { "start": "tsx src/index.ts" } }`);
  writeFileSync(join(root, "src/index.ts"), APP);

  const cancelled = await drive(root, [], [["Anything to leave out?", ENTER], ["same one as DATABASE_URL", CTRL_C]]);
  expect("Ctrl-C part way through saves nothing", cancelled.code === 130 && !existsSync(manifest), cancelled.screen);

  const plain = Bun.spawnSync(["bun", CLI, "scan", root], { stdin: "ignore" });
  expect("without a terminal, an open question fails and saves nothing", plain.exitCode === 1 && plain.stderr.toString().includes("AUTH_URL") && !existsSync(manifest), plain.stderr.toString());

  const saved = await drive(root, [], [["Anything to leave out?", ENTER], ["same one as DATABASE_URL", ENTER], ["What next?", DOWN + DOWN + ENTER]]);
  const env = existsSync(manifest) ? (await Bun.file(manifest).json()).services.web.env : {};
  expect("the answers are saved", saved.code === 0 && env.AUTH_URL?.from === "db.url" && env.DATABASE_URL?.from === "db.url", saved.screen);

  const again = await drive(root, ["scan"], []);
  expect("a second run asks nothing", again.code === 0 && again.screen.includes("already up to date"), again.screen);
  const quiet = Bun.spawnSync(["bun", CLI, "scan", root], { stdin: "ignore" });
  expect("once answered, it passes without a terminal", quiet.exitCode === 0, quiet.stderr.toString());

  writeFileSync(manifest, "{ broken");
  const broken = Bun.spawnSync(["bun", CLI, "scan", root], { stdin: "ignore" });
  expect("a broken manifest is reported and not replaced", broken.exitCode === 1 && (await Bun.file(manifest).text()) === "{ broken", broken.stderr.toString());
  if (process.argv.includes("--show")) console.log(saved.screen);
} catch (error) {
  expect("the guided flow", false, (error as Error).message);
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log(failed === 0 ? "\nGuided flow: PASS" : `\nGuided flow: FAIL, ${failed} checks`);
// Exits now, because the time limits above would otherwise keep it waiting.
process.exit(failed === 0 ? 0 : 1);
