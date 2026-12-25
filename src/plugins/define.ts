import type { Detector, PackageCall } from "../detectors/types";
import { emptyAddress, traceAddress, type Part } from "../scanner/connection";
import type { Value } from "../scanner/evaluate";

/** One way a library is called. It is plain data, so a plugin cannot run code on the developer's machine. */
export interface DetectRule {
  /** Package names, such as "pg". */
  package: string | string[];
  /** The function or class: "createClient". Use "default" for what the package itself exports. */
  call: string | string[];
  /** True if it has to be called with `new`. */
  isNew?: boolean;
  /** Which arguments carry the address, and what a plain value in each one holds. Defaults to the first, as a URL. */
  args?: Part[];
  /** Options that make up the address, with dots for nested ones: { "socket.host": "host" }. */
  options: Record<string, Part>;
  /** Variables the library reads by itself when the code gives no address. */
  defaults?: Record<string, Part>;
  /** For a method of something the package made: "Storage" for `new Storage().bucket(name)`. */
  on?: string;
  /** The call uses a connection made elsewhere, such as an upload that names its bucket. It adds to what is found but is never a gap. */
  detail?: true;
}

export interface Recipe {
  image: string;
  port: number;
  /** Where the image keeps its data, so that it survives a restart. */
  data: string;
  env?: Record<string, string>;
  command?: string[];
  /** Run inside the container. It is ready when this succeeds. */
  ready: string[];
  /** Local logins. These are only for a database on the developer's own machine. */
  user?: string;
  password?: string;
  database?: string;
  url: string;
}

export interface Plugin {
  /** A `bucket` is told apart from others by its name alone, because one login often opens several. */
  resource: { type: string; name: string; kind?: "bucket" };
  detect: DetectRule[];
  /** Left out if it cannot run on the developer's machine yet. Its values then come from .env. */
  recipe?: Recipe;
}

export const definePlugin = (plugin: Plugin): Plugin => plugin;

const argument = ({ call, evaluator }: PackageCall, index: number): Value[] => (call.args[index] ? evaluator.evaluate(call.args[index], [], call.scope) : []);

/** Turns a rule into a detector. */
export function detectorFor(type: string, rule: DetectRule): Detector {
  const packages = [rule.package].flat();
  const calls = [rule.call].flat();
  const keys = Object.keys(rule.options);
  return {
    name: packages[0]!.startsWith("global:Bun.") ? "bun" : packages[0]!,
    methods: rule.isNew ? [] : calls,
    connection(call) {
      const { callee, evaluator } = call;
      if (!packages.includes(callee.pkg) || (rule.isNew && !call.isNew) || callee.callee?.members.at(-1) !== rule.on) return undefined;
      if (!calls.includes(callee.members.at(-1) ?? "default")) return undefined;

      const address = emptyAddress();
      const parts = rule.args ?? ["url"];
      const given = parts.map((_, index) => argument(call, index));
      // (port, host) is only meant when both are plain values. Otherwise the first is a URL and the second is options.
      const positional = parts.length > 1 && !!given[1]?.length && given[1].every((value) => value.kind !== "object");
      given.forEach((values, index) => traceAddress(evaluator, values, keys, address, 0, positional || parts.length === 1 ? parts[index] : "url"));
      if (rule.detail) address.unresolved.clear();

      if (rule.defaults && address.envs.size === 0 && address.unresolved.size === 0 && !address.literal) {
        // The defaults apply only if the code really leaves the address out. An address that led nowhere is a gap in
        // what the scanner can read, and naming variables for it would be a guess.
        const values = given.flat();
        const leavesItOut = call.call.args.length === 0 || (values.length > 0 && values.every((value) => value.kind === "object" && !mentions(value, keys)));
        if (!leavesItOut) address.unresolved.add("the address could not be followed");
        else
          for (const [name, part] of Object.entries(rule.defaults)) {
            address.envs.add(name);
            address.parts.set(name, part);
          }
      }
      return { type, address };
    },
  };
}

function mentions(value: Extract<Value, { kind: "object" }>, keys: string[]): boolean {
  return value.node.properties.some((item) => !item.name || keys.includes(item.name.getText().replace(/["']/g, "")));
}
