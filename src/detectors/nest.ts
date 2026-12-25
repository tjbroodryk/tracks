import { emptyAddress, traceAddress } from "../scanner/connection";
import { rootOf, type ExternalValue } from "../scanner/evaluate";
import type { Detector, PackageCall } from "./types";

const argument = ({ call, evaluator }: PackageCall, index: number) => (call.args[index] ? evaluator.evaluate(call.args[index], [], call.scope) : []);

/** The way the app was made: `NestFactory.create`, `createMicroservice` or `createApplicationContext`. */
export function nestFactoryOf(value: ExternalValue): string | undefined {
  const root = rootOf(value);
  return root.pkg === "@nestjs/core" && root.members[0] === "NestFactory" ? root.members[1] : undefined;
}

export const nest: Detector = {
  name: "nestjs",
  methods: ["listen", "createApplicationContext", "createMicroservice", "startAllMicroservices"],
  listener(call) {
    const { callee, evaluator } = call;
    if (!callee.callee || callee.members.at(-1) !== "listen" || nestFactoryOf(callee) !== "create") return undefined;
    const values = argument(call, 0).flatMap((value) => (value.kind === "object" ? evaluator.evaluate(value.node, ["port"], value.scope) : [value]));
    return { framework: "nestjs", portEnvs: [...new Set(values.flatMap((value) => (value.kind === "env" ? [value.name] : [])))] };
  },
  worker: ({ callee }) => !callee.callee && nestFactoryOf(callee) === "createMicroservice",
  process: ({ callee }) => !callee.callee && nestFactoryOf(callee) === "createApplicationContext",
};

interface ModuleRule {
  pkg: RegExp;
  module: string;
  type: string;
  /** Method a `useClass` provider must have. */
  method: string;
  /** Options that hold the address, or a client. */
  keys: string[];
}

const REDIS_KEYS = ["url", "host", "port", "username", "password", "db", "nodes"];
const under = (...names: string[]) => names.flatMap((name) => [name, ...REDIS_KEYS.map((key) => `${name}.${key}`)]);

const MODULES: ModuleRule[] = [
  { pkg: /^@nestjs\/bullmq$/, module: "BullModule", type: "redis", method: "createSharedConfiguration", keys: under("connection") },
  { pkg: /^@nestjs\/bull$/, module: "BullModule", type: "redis", method: "createSharedConfiguration", keys: [...under("redis"), "url"] },
  { pkg: /^@nestjs-modules\/ioredis$/, module: "RedisModule", type: "redis", method: "createRedisModuleOptions", keys: [...REDIS_KEYS, ...under("options", "config")] },
  { pkg: /^@(liaoliaots|songkeys)\/nestjs-redis$/, module: "RedisModule", type: "redis", method: "createRedisOptions", keys: under("config") },
];

/** Nest modules that open a connection from their options, given directly or by a factory. */
export const nestModules: Detector = {
  name: "nestjs",
  methods: ["forRoot", "forRootAsync", "registerQueue", "registerQueueAsync"],
  connection(call) {
    const { callee, evaluator } = call;
    const rule = MODULES.find((item) => item.pkg.test(callee.pkg) && callee.members[0] === item.module);
    if (!rule || callee.callee) return undefined;
    const method = callee.members.at(-1) ?? "";
    const given = call.call.args.flatMap((_, index) => argument(call, index));
    const options = method.endsWith("Async") ? evaluator.moduleOptions(given, rule.method) : given;
    const address = traceAddress(evaluator, options.filter((value) => value.kind === "object"), rule.keys, emptyAddress());
    // registerQueue only names a queue, unless it is given an address of its own.
    if (method.startsWith("registerQueue") && address.envs.size === 0) return undefined;
    return { type: rule.type, address };
  },
};
