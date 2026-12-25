import { forEachCall, lastName, type CallLike } from "../scanner/codebase";
import { rootOf, type Evaluator, type ExternalValue, type Value } from "../scanner/evaluate";
import type { Framework } from "../scanner/types";
import type { Detector, PackageCall } from "./types";

const evaluate = ({ call, evaluator }: PackageCall, index: number, path: string[] = []) => (call.args[index] ? evaluator.evaluate(call.args[index], path, call.scope) : []);

const envsIn = (values: Value[]) => [...new Set(values.flatMap((value) => (value.kind === "env" ? [value.name] : [])))];

/** Which framework made this value: an `express()` app, a router, or a Hono app. */
export function frameworkOf(value: Value): Framework | undefined {
  if (value.kind !== "external" || !value.callee) return undefined;
  const root = rootOf(value);
  if (root.pkg === "express" && root.members.length === 0) return "express";
  if (/^(hono|@hono\/zod-openapi)(\/(quick|tiny))?$/.test(root.pkg) && ["Hono", "OpenAPIHono"].includes(root.members.at(-1) ?? "")) return "hono";
  return undefined;
}

/** The port from `listen(port)` or `listen({ port })`. */
function port(call: PackageCall, index: number): string[] {
  return envsIn(evaluate(call, index).flatMap((value) => (value.kind === "object" ? call.evaluator.evaluate(value.node, ["port"], value.scope) : [value])));
}

function isListen(callee: ExternalValue): boolean {
  return callee.members.at(-1) === "listen" && !!callee.callee;
}

export const express: Detector = {
  name: "express",
  methods: ["listen"],
  listener(call) {
    const { callee, evaluator } = call;
    if (!isListen(callee)) return undefined;
    if (frameworkOf(callee) === "express") return { framework: "express", portEnvs: port(call, 0) };
    // http.createServer(app).listen(port), also written as new http.Server(app)
    const server = rootOf(callee);
    if (!/^https?$/.test(server.pkg)) return undefined;
    let made: ExternalValue | undefined = callee;
    while (made?.callee?.callee) made = made.callee;
    if (!made?.call) return undefined;
    const { args, scope } = made.call;
    const handlers = [...args.flatMap((arg) => evaluator.evaluate(arg, [], scope)), ...requestListeners(call, made.call.node)];
    return handlers.some((value) => leadsTo("express", evaluator, value)) ? { framework: "express", portEnvs: port(call, 0) } : undefined;
  },
};

export const hono: Detector = {
  name: "hono",
  methods: ["serve", "createAdaptorServer"],
  listener(call) {
    const { callee } = call;
    const isServe = (callee.pkg === "@hono/node-server" && !callee.callee && ["serve", "createAdaptorServer"].includes(callee.members.at(-1) ?? "")) || ["global:Bun.serve", "global:Deno.serve"].includes(callee.pkg);
    if (!isServe) return undefined;
    // serve(app), serve({ fetch: app.fetch, port }) and serve({ port }, app.fetch)
    const handlers = call.call.args.flatMap((_, index) => [...evaluate(call, index), ...evaluate(call, index, ["fetch"])]);
    const servesHono = callee.pkg === "@hono/node-server" || handlers.some((value) => leadsTo("hono", call.evaluator, value));
    return servesHono ? { framework: "hono", portEnvs: port(call, 0) } : undefined;
  },
};

/** True for the app itself, and for a function that calls it: `fetch: (req) => app.fetch(req)`. */
function leadsTo(framework: Framework, evaluator: Evaluator, value: Value): boolean {
  if (frameworkOf(value) === framework) return true;
  if (value.kind !== "function") return false;
  let found = false;
  forEachCall(value.node, ({ expression }) => {
    found ||= evaluator.evaluate(expression, [], value.scope).some((item) => frameworkOf(item) === framework);
  });
  return found;
}

/** Handlers added after the server was made: `server.on("request", app)`. `server` is the call that made it. */
function requestListeners({ call, evaluator }: PackageCall, server: CallLike): Value[] {
  const found: Value[] = [];
  forEachCall(call.node.getSourceFile(), ({ expression, arguments: args }) => {
    if (!["on", "addListener"].includes(lastName(expression) ?? "") || !args?.[1]) return;
    if (!evaluator.evaluate(args[0]!).some((value) => value.kind === "literal" && value.text === "request")) return;
    if (evaluator.evaluate(expression).some((value) => value.kind === "external" && value.callee?.call === undefined && value.call?.node === server)) found.push(...evaluator.evaluate(args[1]));
  });
  return found;
}
