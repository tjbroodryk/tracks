import { emptyAddress, traceAddress, type Address } from "../scanner/connection";
import type { Value } from "../scanner/evaluate";
import type { Connection, Detector, PackageCall } from "./types";

const argument = ({ call, evaluator }: PackageCall, index: number) => (call.args[index] ? evaluator.evaluate(call.args[index], [], call.scope) : []);

const TYPEORM_KEYS = ["url", "host", "port", "username", "password", "database", ...["url", "host", "port", "username", "password", "database"].flatMap((key) => [`replication.master.${key}`, `replication.slaves.${key}`])];

/** `new DataSource({ type: "postgres", ... })`, `createConnection(...)` and Nest's `TypeOrmModule.forRoot(...)`. */
export const typeorm: Detector = {
  name: "typeorm",
  methods: ["forRoot", "forRootAsync", "createConnection"],
  connection(call) {
    const { callee, evaluator } = call;
    const name = callee.members.at(-1) ?? "";
    if (callee.callee) return undefined;
    if (callee.pkg === "typeorm" && ((name === "DataSource" && call.isNew) || name === "createConnection")) return typeormAddress(call, argument(call, 0));
    if (callee.pkg !== "@nestjs/typeorm" || callee.members[0] !== "TypeOrmModule") return undefined;
    if (name === "forRoot") return typeormAddress(call, argument(call, 0));
    return name === "forRootAsync" ? typeormAddress(call, evaluator.moduleOptions(argument(call, 0), "createTypeOrmOptions")) : undefined;
  },
};

function typeormAddress({ evaluator }: PackageCall, given: Value[]): Connection | undefined {
  // A factory can return different options for each environment. Only the Postgres ones count.
  const matching = given.flatMap((value) => {
    if (value.kind !== "object") return [];
    const types = evaluator.evaluate(value.node, ["type"], value.scope);
    if (types.some((item) => item.kind === "literal" && /^(aurora-)?postgres$/.test(item.text))) return [{ value, sure: true }];
    return types.some((item) => item.kind !== "literal") ? [{ value, sure: false }] : [];
  });
  if (matching.length === 0) return undefined;
  const address = traceAddress(evaluator, matching.map((item) => item.value), TYPEORM_KEYS);
  return { type: "postgres", address, ...(!matching.some((item) => item.sure) && { question: "The kind of database is itself a setting. Is this Postgres?" }) };
}

const PRISMA_KEYS = ["datasourceUrl", "datasources.db.url", "adapter", "connectionString", "host", "port", "user", "password", "database"];

export const prisma: Detector = {
  name: "prisma",
  methods: ["PrismaClient"],
  connection(call) {
    const { callee, evaluator, code } = call;
    if (callee.pkg !== "@prisma/client" || callee.callee || callee.members.at(-1) !== "PrismaClient" || !call.isNew) return undefined;
    const schema = code.prismaSchemaFor(call.call.node.getSourceFile().fileName, evaluator.importsOf(call.call.node));
    const address: Address = emptyAddress();
    for (const value of argument(call, 0)) if (value.kind === "object") traceAddress(evaluator, [value], PRISMA_KEYS, address);
    if (schema && !/^postgres(ql)?$/.test(schema.provider)) return undefined;
    if (address.envs.size > 0) return { type: "postgres", address };
    if (!schema) return { type: "postgres", address, question: "This uses Prisma, but its schema was not found. Is the database Postgres?" };
    // An address given in code replaces the one in the schema, so if it led nowhere the schema is no help.
    if (!address.literal && address.unresolved.size === 0) for (const name of schema.envs) {
      address.envs.add(name);
      address.parts.set(name, "url");
    }
    return { type: "postgres", address };
  },
};
