import { emptyAddress, traceAddress, type Address } from "../scanner/connection";
import { redis } from "../plugins/redis";
import type { Detector, PackageCall } from "./types";

const ADDRESS_KEYS = Object.keys(redis.detect[0]!.options);

const evaluate = ({ call, evaluator }: PackageCall, index: number) => (call.args[index] ? evaluator.evaluate(call.args[index], [], call.scope) : []);

const BULLMQ_CLASSES = ["Queue", "Worker", "QueueEvents", "FlowProducer", "QueueScheduler"];

/** BullMQ always needs Redis. The address is under `connection` in the options, or in a client passed there. */
export const bullmq: Detector = {
  name: "bullmq",
  methods: [],
  connection(call) {
    if (!isBullmq(call, BULLMQ_CLASSES)) return undefined;
    const { evaluator } = call;
    const connection = call.call.args.flatMap((_, index) => evaluate(call, index)).flatMap((value) => (value.kind === "object" ? evaluator.evaluate(value.node, ["connection"], value.scope) : []));
    return { type: "redis", address: traceAddress(evaluator, connection, ADDRESS_KEYS) };
  },
  worker: (call) => isBullmq(call, ["Worker"]),
};

function isBullmq({ callee, isNew }: PackageCall, names: string[]): boolean {
  return callee.pkg === "bullmq" && !callee.callee && isNew && names.includes(callee.members.at(-1) ?? "");
}

/** Bull takes the address as the second argument, or under `redis` in the options. */
export const bull: Detector = {
  name: "bull",
  methods: ["process"],
  connection(call) {
    const { callee, evaluator } = call;
    if (callee.pkg !== "bull" || callee.callee || !["Queue", undefined].includes(callee.members.at(-1))) return undefined;
    const address: Address = emptyAddress();
    for (const index of [1, 2])
      for (const value of evaluate(call, index)) {
        if (value.kind !== "object") traceAddress(evaluator, [value], ADDRESS_KEYS, address);
        else traceAddress(evaluator, evaluator.evaluate(value.node, ["redis"], value.scope), ADDRESS_KEYS, address);
      }
    return { type: "redis", address };
  },
  worker: ({ callee }) => callee.pkg === "bull" && callee.members.at(-1) === "process" && !!callee.callee,
};
