import { expect, test } from "bun:test";
import { scanCode } from "./helpers";

const SERVER = `import express from "express"; import { z } from "zod"; express().listen(process.env.PORT); declare const send: any;`;
const settings = (code: string) => Object.fromEntries(scanCode(SERVER + code).settings.map((item) => [item.name, item.required]));

test.each([
  ["a check that throws", `if (!process.env.KEY) throw new Error("no key");`, { KEY: true }],
  ["a check on a variable", `const key = process.env.KEY; if (!key) { process.exit(1); }`, { KEY: true }],
  ["two checked together", `if (!process.env.A || !process.env.B) throw new Error();`, { A: true, B: true }],
  ["a non-null assertion", `send(process.env.KEY!);`, { KEY: true }],
  ["a schema", `z.object({ KEY: z.string(), LEVEL: z.string().default("info"), NOTE: z.string().optional() }).parse(process.env);`, { KEY: true, LEVEL: false, NOTE: false }],
  ["a fallback", `send(process.env.KEY ?? "x");`, { KEY: false }],
  ["a value passed along", `send({ dsn: process.env.KEY });`, { KEY: false }],
  ["a check that only skips", `if (!process.env.KEY) console.log("off");`, { KEY: false }],
  ["variables the system sets", `send(process.env.NODE_ENV!, process.env.HOME!);`, {}],
  ["the port and databases", `import { Pool } from "pg"; new Pool({ connectionString: process.env.DATABASE_URL! });`, {}],
] as [string, string, Record<string, boolean>][])("%s", (_, code, expected) => expect(settings(code)).toEqual(expected));

const fallbacks = (code: string) => Object.fromEntries(scanCode(SERVER + code).settings.map((item) => [item.name, item.fallback]));
test.each([
  ["a value of its own", `send(process.env.KEY ?? "info");`, true],
  ["a number of its own", `send(Number(process.env.KEY) || 5);`, true],
  ["a switch that is off when missing", `send(process.env.KEY === "true");`, true],
  ["a default in a schema", `z.object({ KEY: z.string().default("info") }).parse(process.env);`, true],
  ["a default when taken apart", `const { KEY = "info" } = process.env; send(KEY);`, true],
  ["a value that only works on this machine", `send(process.env.KEY ?? "http://localhost:3000");`, false],
  ["an empty value", `send(process.env.KEY || "");`, false],
  ["another variable", `send(process.env.KEY ?? process.env.HOME);`, false],
  ["a comparison with what a caller sent", `send((given: string) => given === process.env.KEY);`, false],
  ["a value in one place but not the other", `send(process.env.KEY ?? "a"); send(process.env.KEY);`, false],
] as [string, string, boolean][])("fallback: %s", (_, code, expected) => expect(fallbacks(code)).toEqual({ KEY: expected }));

const HELPER = `function requireEnv(name: string) { const value = process.env[name]; if (!value) throw new Error(name); return value; }\n`;
const read = (code: string) => scanCode(`${HELPER}${code}`).settings.map((item) => `${item.name}${item.required ? " needed" : ""}`).sort();

test("a variable read through a helper is found, and is only demanded if the call always runs", () => {
  expect(read(`export const key = requireEnv("API_KEY"); export function send() { return requireEnv("SMS_TOKEN"); }`)).toEqual(["API_KEY needed", "SMS_TOKEN"]);
});

test("a call that is not to a helper that reads the environment is not a variable", () => {
  expect(read(`const label = (name: string) => name; label("API_KEY"); requireEnv("not-a-variable"); logger.requireEnv("OTHER_KEY");`)).toEqual([]);
  expect(scanCode(`function look(name: string) { return process.env[name]; } look("MAYBE");`).settings).toEqual([]);
});
