/** Runs every check at once and prints the output of any that fails, then a summary. */
const checks: [name: string, command: string[]][] = [
  ["types", ["bun", "check"]],
  ["unit tests", ["bun", "test", "test"]],
  ["guided flow in a terminal", ["bun", "bench/terminal.ts"]],
  ["fresh clone with Docker", ["bun", "bench/local.ts"]],
  ["cloud configuration", ["bun", "bench/cloud.ts"]],
  ["Railway configuration", ["bun", "bench/railway.ts"]],
  ["58 real apps", ["bun", "bench/run.ts"]],
];
const run = async ([name, command]: (typeof checks)[number]) => {
  const begun = performance.now();
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { name, code, text: out + err, took: (performance.now() - begun) / 1000 };
};
// The benchmark uses every core, so it goes last. Otherwise it could slow the timed checks enough to fail them.
const results = [...(await Promise.all(checks.slice(0, -1).map(run))), await run(checks.at(-1)!)];
for (const { name, code, text } of results) if (code !== 0) console.log(`--- ${name}\n${text}`);
for (const { name, code, text, took } of results) console.log(`${code !== 0 ? "FAIL" : text.startsWith("SKIPPED") ? "skip" : "ok  "} ${name} (${took.toFixed(1)}s)`);
process.exitCode = results.every(({ code }) => code === 0) ? 0 : 1;
