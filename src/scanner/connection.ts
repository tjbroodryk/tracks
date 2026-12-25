import { callsIn, rootOf, type Evaluator, type Value } from "./evaluate";

/** Packages whose results still stand for the address they were given: clients, URL parsers and file reads. */
const KEEPS_ADDRESS = /^(ioredis|redis|@redis\/client|pg|postgres|pg-connection-string|@prisma\/adapter-pg|url|fs|fs\/promises|global:URL)$/;

/** What a resource can fill in: the first six for a database, the rest for a bucket. */
export const OUTPUTS = ["url", "host", "port", "user", "password", "database", "endpoint", "region", "bucket", "accessKey", "secretKey"] as const;
export type Output = (typeof OUTPUTS)[number];

/** The part of an address a variable holds. "file" names a file with the value in it, and
 * "other" is for what only the user can supply, such as the nodes of a cluster or a Google key. */
export type Part = Output | "file" | "other";

const PART_OF_KEY: Record<string, Part> = {
  host: "host", hostname: "host", port: "port", user: "user", username: "user", password: "password", pass: "password",
  sentinelPassword: "other", sentinels: "other", rootNodes: "other", database: "database", db: "database", name: "other", path: "url",
  // MinIO's endPoint is a bare host name. Everyone else's endpoint is a whole address.
  endpoint: "endpoint", endPoint: "host", region: "region", bucket: "bucket", Bucket: "bucket", accessKeyId: "accessKey", accessKey: "accessKey",
  secretAccessKey: "secretKey", secretKey: "secretKey", projectId: "other", apiEndpoint: "other", keyFilename: "file", client_email: "other", private_key: "other",
};
const OF_BUCKET = new Set<Part>(["endpoint", "region", "bucket", "accessKey", "secretKey"]);

export interface Address {
  envs: Set<string>;
  parts: Map<string, Part>;
  unresolved: Set<string>;
  /** A fixed address was written in the code. */
  literal: boolean;
}

export const emptyAddress = (): Address => ({ envs: new Set(), parts: new Map(), unresolved: new Set(), literal: false });

/**
 * Collects the environment variables behind a connection argument. The argument may be a URL, an options object, or an
 * existing client. `keys` names the options that make up an address, with dots for nested ones ("socket.host").
 */
export function traceAddress(evaluator: Evaluator, values: Value[], keys: string[], into = emptyAddress(), depth = 0, part: Part = "url"): Address {
  for (const value of values) {
    switch (value.kind) {
      case "env":
        into.envs.add(value.name);
        if (!into.parts.has(value.name)) into.parts.set(value.name, /_FILE$/.test(value.name) ? "file" : value.holds === "part" ? (OF_BUCKET.has(part) ? "other" : partFromName(value.name)) : (value.holds ?? part));
        break;
      case "literal":
        into.literal = true;
        break;
      case "object":
        for (const key of keys) traceAddress(evaluator, evaluator.evaluate(value.node, key.split("."), value.scope), keys, into, depth + 1, PART_OF_KEY[key.split(".").at(-1)!] ?? part);
        break;
      case "external": {
        // An existing client, or a helper such as parse(url): the address is in what it was given.
        const before = into.envs.size;
        // For these, look at every step: `client.duplicate()` and `readFileSync(path).trim()`.
        const calls = KEEPS_ADDRESS.test(rootOf(value).pkg) ? callsIn(value) : value.call ? [value.call] : [];
        if (depth < 5) for (const { args, scope } of calls) for (const arg of args) traceAddress(evaluator, evaluator.evaluate(arg, [], scope), keys, into, depth + 1, rootOf(value).pkg.startsWith("fs") ? "file" : "url");
        if (into.envs.size === before) into.unresolved.add(`comes from ${value.pkg}`);
        break;
      }
      case "unknown":
        into.unresolved.add(value.reason);
        break;
      default:
        into.unresolved.add("the address could not be followed");
    }
  }
  return into;
}

/** For a variable inside a longer string, such as `postgres://${DB_USER}:${DB_PASS}@db`, only its name says what it holds. */
export function partFromName(name: string): Part {
  if (/HOST|ADDR|SERVER|ENDPOINT/i.test(name)) return "host";
  if (/PORT/i.test(name)) return "port";
  if (/USER/i.test(name)) return "user";
  if (/PASS|PWD|SECRET|TOKEN|AUTH/i.test(name)) return "password";
  if (/UR[LI]|DSN/i.test(name)) return "url";
  return /NAME|DATABASE|DB|SCHEMA/i.test(name) ? "database" : "host";
}

/** The same for a bucket. Google's keys are "other", because only the user can supply them. */
export function bucketPartFromName(type: string, name: string): Part {
  if (/BUCKET/i.test(name)) return "bucket";
  if (type !== "s3") return "other";
  if (/ENDPOINT|UR[LI]|HOST/i.test(name)) return "endpoint";
  if (/REGION/i.test(name)) return "region";
  if (/SECRET/i.test(name)) return "secretKey";
  return /KEY/i.test(name) ? "accessKey" : "other";
}
