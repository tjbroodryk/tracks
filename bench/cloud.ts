/**
 * Checks generated cloud configuration against the real provider schemas, then previews it in full. With nothing created
 * yet, a preview never has to ask Google, so a made-up token is enough. It needs no account and creates nothing. Set TOFU to use a copy of OpenTofu that is not on the PATH.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyManifest, type Manifest } from "../src/core/manifest";
import { makePlan } from "../src/plan";

const tofu = process.env.TOFU ?? Bun.which("tofu");
if (!tofu) {
  console.log("SKIPPED: OpenTofu is not installed, so the generated configuration was not checked against Google's schema.");
  process.exit(0);
}

const manifests: Record<string, Manifest> = {
  "every kind of thing": {
    ...emptyManifest(), name: "Shop & Co", target: "gcp", gcp: { project: "my-project" },
    services: {
      api: { entry: "src/main.ts", kind: "web", alwaysOn: true, env: { APP_PORT: { port: true }, DATABASE_URL: { from: "db.url" }, REDIS_URL: { from: "cache.url" }, KEY: { secret: true } } },
      "mail-jobs": { entry: "src/jobs.ts", kind: "worker", alwaysOn: true, env: { DB_HOST: { from: "db.host" }, DB_PORT: { from: "db.port" }, DB_USER: { from: "db.user" }, DB_PASSWORD: { from: "db.password" }, DB_NAME: { from: "db.database" }, KEY: { secret: true } } },
      gone: { entry: "src/gone.ts", kind: "web", alwaysOn: true, env: {}, orphaned: true },
    },
    resources: {
      db: { type: "postgres", mode: "managed", foundAt: "a.ts:1" },
      old: { type: "postgres", mode: "managed", foundAt: "a.ts:2", orphaned: true },
      cache: { type: "redis", mode: "managed", foundAt: "a.ts:3", environments: { production: { mode: "external", url: { secret: "REDIS_URL" }, network: { vpc: "default", subnet: "apps" } } } },
    },
  },
  "a service and nothing else": { ...emptyManifest(), target: "gcp", gcp: { project: "my-project" }, services: { web: { entry: "a.ts", kind: "web", alwaysOn: false, env: { PORT: { port: true } } } } },
};

let failed = 0;
const root = mkdtempSync(join(tmpdir(), "cloud-"));
try {
  await Promise.all(Object.entries(manifests).map(async ([name, manifest], index) => {
    const { plan } = makePlan("/work/app", manifest, "production");
    const dir = join(root, String(index));
    await Bun.write(join(dir, "main.tf.json"), Object.values(plan.files)[0] ?? "{}");
    let text = plan.problems.join("\n");
    let ok = plan.problems.length === 0;
    // The real state record is a bucket in the user's account, so this check keeps its own beside the file.
    await Bun.write(join(dir, "backend_override.tf.json"), `{ "terraform": { "backend": { "local": {} } } }`);
    const images = Object.entries(manifest.services).filter(([, item]) => !item.orphaned).flatMap(([name]) => ["-var", `image_${name.replace(/\W/g, "_")}=example.invalid/image`]);
    for (const args of [["init", "-input=false", "-no-color"], ["validate", "-no-color"], ["plan", "-input=false", "-no-color", "-refresh=false", ...images]]) {
      if (!ok) break;
      const child = Bun.spawn([tofu, ...args], { cwd: dir, env: { ...process.env, GOOGLE_OAUTH_ACCESS_TOKEN: "not-a-real-token" }, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      ok = code === 0;
      text = out + err;
    }
    if (ok && !/^Plan: [1-9]\d* to add, 0 to change, 0 to destroy\.$/m.test(text)) ok = false;
    if (!ok) failed++;
    console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok ? `: ${/^Plan: (.*)\.$/m.exec(text)?.[1]}` : `\n${text}`}`);
  }));
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log(failed === 0 ? "\nGenerated cloud configuration: PASS" : `\nGenerated cloud configuration: FAIL, ${failed}`);
process.exitCode = failed === 0 ? 0 : 1;
