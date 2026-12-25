import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { CLI_NAME } from "../constants";
import { inEnvironment, partsUsed, type Connection } from "../core/environment";
import { productionPlan } from "./production";
import type { DeployPlan, Provider } from "./types";

/** The SDK version the generated file is checked against. */
export const RAILWAY_SDK = "3.26.0";
/** The port every web service listens on. Railway passes the port in PORT. An app that reads it from another variable gets this one in both. */
export const PORT = "8080";

/** What Railway creates for each type, and the variable that holds each part of its private address. */
const DATABASES: Record<string, { helper: string; detail: string; parts: Partial<Record<keyof Connection, string>> }> = {
  postgres: { helper: "postgres", detail: "Railway Postgres, private", parts: { url: "DATABASE_URL", host: "PGHOST", port: "PGPORT", user: "PGUSER", password: "PGPASSWORD", database: "PGDATABASE" } },
  s3: { helper: "bucket", detail: "Railway bucket, private", parts: { endpoint: "ENDPOINT", region: "REGION", bucket: "BUCKET", accessKey: "ACCESS_KEY_ID", secretKey: "SECRET_ACCESS_KEY" } },
  redis: { helper: "redis", detail: "Railway Redis, private", parts: { url: "REDIS_URL", host: "REDISHOST", port: "REDISPORT", user: "REDISUSER", password: "REDISPASSWORD" } },
};

/** Railway refuses a bucket with no region, though its SDK accepts one. */
const BUCKET_REGIONS = ["ams", "iad", "sin", "sjc"] as const;

/** Code to be written as it is, not quoted. */
class Code { constructor(readonly text: string) {} }

function write(value: unknown, indent = ""): string {
  if (value instanceof Code) return value.text;
  if (!value || typeof value !== "object") return JSON.stringify(value);
  const inner = `${indent}  `;
  const lines = Object.entries(value).map(([key, item]) => `${inner}${/^[A-Za-z_]\w*$/.test(key) ? key : JSON.stringify(key)}: ${write(item, inner)},\n`);
  return lines.length > 0 ? `{\n${lines.join("")}${indent}}` : "{}";
}

/** Turns a manifest into the TypeScript file Railway's own CLI plans and applies. It contacts nothing. */
export const railway: Provider = {
  name: "railway",
  plan(manifest, { root, environment }) {
    const plan: DeployPlan = { lines: [], problems: [], warnings: [], secrets: [], given: [], files: {} };
    const variables = new Map<string, string>();
    /** A name for the file's own use. Numbered, because two names can be the same once made into code. */
    const variable = (name: string) => {
      const base = `${name.replace(/\W/g, "_")}_`.replace(/^(?=\d)/, "_");
      let id = base;
      for (let i = 2; [...variables.values()].includes(id); i++) id = `${base}${i}`;
      variables.set(name, id);
      return id;
    };
    const helpers = new Set(["defineRailway", "project"]);
    const body: string[] = [];
    const secret = (name: string, service: string, variable: string) => {
      plan.given!.push({ service, variable, secret: name });
      if (!plan.secrets.includes(name)) plan.secrets.push(name);
      helpers.add("preserve");
      // Keeps whatever value Railway already has, so the value never passes through this file.
      return new Code("preserve()");
    };

    for (const name of Object.keys(manifest.resources)) {
      const item = inEnvironment(manifest, name, environment);
      if (item.mode === "external") {
        if (item.orphaned) continue;
        const missing = partsUsed(manifest, name).filter((part) => !item[part]);
        if (missing.length > 0) plan.problems.push(`${name} (${item.type}) is one you supply, but its ${missing.join(", ")} is not set. Run: ${CLI_NAME} connect ${name} --env ${environment}`);
        if (item.network) plan.problems.push(`${name} is on a private Google Cloud network, which Railway cannot join.`);
        plan.lines.push({ action: "connect", what: `${item.type} "${name}"`, detail: "yours; it is never changed or deleted" });
        continue;
      }
      const database = DATABASES[item.type];
      if (!database) {
        if (item.orphaned) continue;
        plan.problems.push(`${name} (${item.type}) ${item.type === "gcs" ? "is Google Cloud Storage, and Railway's buckets only work with code written for S3" : "cannot be created on Railway yet"}. Use one you already have. Run: ${CLI_NAME} connect ${name} --env ${environment}`);
        continue;
      }
      // Railway picks the real name and the keys of a bucket, so code that fixes any of these would never reach it.
      const unread = item.type !== "s3" || item.orphaned ? [] : (["endpoint", "bucket", "accessKey", "secretKey"] as const).filter((part) => !partsUsed(manifest, name).includes(part));
      if (unread.length > 0) {
        plan.problems.push(`${name} (s3) cannot be a Railway bucket, because no variable was found that gives the code its ${unread.join(", ")}. Read ${unread.length > 1 ? "them" : "it"} from the environment, or use a bucket you already have. Run: ${CLI_NAME} connect ${name} --env ${environment}`);
        continue;
      }
      const region = manifest.railway?.region ?? "ams";
      if (item.type === "s3" && !BUCKET_REGIONS.some((name) => name === region)) {
        plan.problems.push(`"${region}" is not a Railway bucket region. Set "railway": { "region": "ams" } in the manifest to one of: ${BUCKET_REGIONS.join(", ")}.`);
        continue;
      }
      const detail = item.type === "s3" ? `${database.detail}, in ${region}` : database.detail;
      helpers.add(database.helper);
      // Railway deletes what its file leaves out, so a database the code no longer uses must still be written.
      body.push(`${item.orphaned ? "// The code no longer uses this. Taking it out of this file would delete its data.\n" : ""}const ${variable(name)} = ${database.helper}(${JSON.stringify(name)}${item.type === "s3" ? `, { region: ${JSON.stringify(region)} }` : ""});`);
      plan.lines.push(item.orphaned ? { action: "keep", what: `${item.type} "${name}"`, detail: "the code no longer uses it; its data is kept" } : { action: "create", what: `${item.type} "${name}"`, detail });
    }

    const builds = new Map(Object.entries(manifest.services).filter(([, service]) => !service.orphaned).map(([name, service]) => [name, productionPlan(root, service.entry)]));
    const dockerfiles = [...builds.values()].flatMap((item) => (item.dockerfile ? [join(item.folder, item.dockerfile)] : []));
    for (const [name, service] of Object.entries(manifest.services)) {
      if (service.orphaned) {
        plan.lines.push({ action: "remove", what: `${service.kind} "${name}"`, detail: "the code no longer has it; services hold no data" });
        continue;
      }
      if (variables.has(name)) {
        plan.problems.push(`A service and a database are both called "${name}". Railway needs different names, so rename one in the manifest.`);
        continue;
      }
      const env: Record<string, unknown> = {};
      for (const [key, source] of Object.entries(service.env)) {
        if ("optional" in source) continue;
        if ("secret" in source) env[key] = secret(key, name, key);
        else if ("port" in source) {
          // Set even for PORT itself, so that the port is certain when the public address is made.
          env.PORT = env[key] = PORT;
        } else if ("publicUrl" in source) {
          if (service.kind === "web") env[key] = "https://${{RAILWAY_PUBLIC_DOMAIN}}";
          else plan.problems.push(`${name} is a worker, so it has no public address to put in ${key}.`);
        } else {
          const [target, part] = source.from.split(".") as [string, keyof Connection];
          const item = inEnvironment(manifest, target, environment);
          if (item.mode === "external") {
            const given = item[part];
            if (given) env[key] = secret(given.secret, name, key);
            continue;
          }
          const output = DATABASES[item.type]?.parts[part];
          if (output && item.type === "s3") {
            helpers.add("ref");
            env[key] = new Code(`ref(${variables.get(target)}, ${JSON.stringify(output)})`);
          } else if (output) env[key] = new Code(`${variables.get(target)}.env.${output}`);
          // Redis numbers its databases, and 0 is the one an address without a number means.
          else if (item.type === "redis" && part === "database") env[key] = "0";
        }
      }
      const { folder, dockerfile, build, start } = builds.get(name)!;
      const shared = !!dockerfile && dockerfiles.filter((path) => path === join(folder, dockerfile)).length > 1;
      if (!start && !dockerfile) plan.problems.push(`No package.json script starts ${name} from a finished build. Add one that runs ${service.entry} once built, such as "start": "node dist/index.js".`);
      if (!start && shared) plan.problems.push(`${name} shares ${dockerfile} with another service, so it needs its own package.json script that starts ${service.entry} once built.`);
      helpers.add("service");
      body.push(`const ${variable(name)} = service(${JSON.stringify(name)}, ${write({
        ...(folder && { rootDirectory: folder }),
        ...(dockerfile ? { build: { builder: "DOCKERFILE", dockerfilePath: dockerfile } } : build && { build }),
        // A Dockerfile has its own start command, which is only replaced when two services share the file.
        ...(start && (!dockerfile || shared) && { start }),
        // Railway runs this between building and starting, and keeps the old version running if it fails.
        ...(service.migrate && { preDeploy: service.migrate }),
        ...(service.kind === "web" && !service.alwaysOn && { deploy: { sleepApplication: true } }),
        env,
      })});`);
      plan.lines.push({ action: "create", what: `${service.kind} "${name}"`, detail: `${service.kind === "web" ? `public address, ${service.alwaysOn ? "always running" : "sleeps when idle"}` : "one instance, no public address"}${service.migrate ? `; runs "${service.migrate}" before each new version` : ""}` });
    }
    if (Object.values(manifest.services).every((service) => service.orphaned)) plan.problems.push("There are no services to deploy.");
    if (plan.secrets.length > 0) plan.lines.push({ action: "create", what: "secrets", detail: `${plan.secrets.join(", ")}; you give the values when deploying` });
    if (["ts", "py", "go"].some((ext) => existsSync(join(root, ".railway", `railway.${ext}`)))) plan.warnings.push("This project has its own .railway file. Do not use it with the same Railway project as this one.");
    if (plan.problems.length > 0) return plan;

    const indented = body.join("\n").replace(/^(?=.)/gm, "  ");
    plan.files[`${environment}/railway.ts`] = `// Made by ${CLI_NAME} from the manifest. Changes here are overwritten.
import { ${[...helpers].sort().join(", ")} } from "railway/iac";

// Railway only lets a named file delete what that file created, so anything else in the project is left alone.
export const partial = ${JSON.stringify(CLI_NAME)};

export default defineRailway(() => {
${indented}

  return project(${JSON.stringify(manifest.name ?? basename(root))}, { resources: [${[...variables.values()].join(", ")}] });
});
`;
    plan.files["package.json"] = `${JSON.stringify({ private: true, type: "module", dependencies: { railway: RAILWAY_SDK } }, null, 2)}\n`;
    return plan;
  },
};
