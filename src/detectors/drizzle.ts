import { traceAddress } from "../scanner/connection";
import { postgres } from "../plugins/postgres";
import type { Detector, PackageCall } from "./types";

const ADDRESS_KEYS = Object.keys(postgres.detect[0]!.options);

const argument = ({ call, evaluator }: PackageCall, index: number) => (call.args[index] ? evaluator.evaluate(call.args[index], [], call.scope) : []);

/** Drizzle opens its own `pg` or `postgres` connection when it is given an address and not a client. */
export const drizzle: Detector = {
  name: "drizzle-orm",
  methods: ["drizzle"],
  connection(call) {
    const { callee, evaluator } = call;
    if (!/^drizzle-orm\/(node-postgres|postgres-js|bun-sql)$/.test(callee.pkg) || callee.callee || callee.members[0] !== "drizzle") return undefined;
    const first = argument(call, 0);
    const given = first.flatMap((value) => {
      if (value.kind !== "object") return [value];
      const client = evaluator.evaluate(value.node, ["client"], value.scope);
      return client.length > 0 ? client : evaluator.evaluate(value.node, ["connection"], value.scope);
    });
    // Only an address proves a new connection. A client was already counted where it was made.
    if (!given.some((value) => value.kind === "env" || value.kind === "literal" || value.kind === "object")) return undefined;
    return { type: "postgres", address: traceAddress(evaluator, given, ADDRESS_KEYS) };
  },
};
