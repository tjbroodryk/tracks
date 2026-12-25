import { expect, test } from "bun:test";
import { compare, score, total } from "../bench/score";
import type { Label } from "../bench/types";
import type { ScanResult } from "../src/scanner/types";

// The harness has to notice each way a scan can be wrong, or a good score means nothing.
const label: Label = {
  services: [{ kind: "web", entry: "src/a.ts", framework: "express", portEnvs: ["PORT"], phase: 0, evidence: ["src/a.ts:9"] }],
  resources: [
    { type: "postgres", envs: ["DB"], client: "pg", optional: false, phase: 0, evidence: ["src/db.ts:3"] },
    { type: "redis", envs: ["R"], client: "knex", optional: false, phase: 2, evidence: ["src/r.ts:3"] },
  ],
  other: [],
  notNeeded: [],
  doubts: [],
};
const right = (): ScanResult => ({
  services: [{ kind: "web", entry: "src/a.ts", framework: "express", confidence: "high", portEnvs: ["PORT"], sites: [{ file: "src/a.ts", line: 9, via: "express" }] }],
  resources: [{ type: "postgres", confidence: "high", envs: ["DB"], parts: { DB: "url" }, sites: [{ file: "src/db.ts", line: 3, via: "pg" }], usedBy: [], unresolved: [] }],
  settings: [],
  entries: [],
  filesScanned: 2,
  warnings: [],
});
const after = (change: (result: ScanResult) => void) => {
  const result = right();
  change(result);
  return score(label, result);
};

test("a perfect scan", () => expect(total(score(label, right()))).toMatchObject({ expected: 2, found: 2, missed: 0, invented: 0, envsRight: 2, placeRight: 2 }));
test("a missed resource", () => expect(total(after((r) => r.resources.pop()))).toMatchObject({ found: 1, missed: 1 }));
test("a missed service", () => expect(total(after((r) => r.services.pop()))).toMatchObject({ found: 1, missed: 1 }));
test("an invented resource", () => expect(total(after((r) => r.resources.push({ ...r.resources[0]!, envs: ["OTHER"] })))).toMatchObject({ invented: 1 }));
test("a resource found under the wrong variable is both missed and invented", () => expect(total(after((r) => (r.resources[0]!.envs = ["WRONG"])))).toMatchObject({ missed: 1, invented: 1 }));
test("a missing variable", () => expect(total(after((r) => (r.resources[0]!.envs = [])))).toMatchObject({ found: 2, envsRight: 1 }));
test("a finding with no variable counts only if it points at the right file", () => {
  const untraced = (file: string) => after((r) => Object.assign(r.resources[0]!, { envs: [], sites: [{ file, line: 3, via: "pg" }] }));
  expect(total(untraced("src/db.ts"))).toMatchObject({ found: 2, invented: 0 });
  expect(total(untraced("src/other.ts"))).toMatchObject({ missed: 1, invented: 1 });
});
test("a finding in the wrong file", () => expect(total(after((r) => (r.resources[0]!.sites[0]!.file = "src/x.ts")))).toMatchObject({ placeRight: 1 }));
test("the wrong kind of service", () => expect(total(after((r) => (r.services[0]!.kind = "worker")))).toMatchObject({ missed: 1 }));
test("a needless question", () => expect(total(after((r) => r.resources.push({ ...r.resources[0]!, envs: ["OTHER"], confidence: "medium" })))).toMatchObject({ wrongQuestions: 1, invented: 0 }));
test("a later-phase resource does not count for or against", () => expect(total(after((r) => r.resources.push({ ...r.resources[0]!, type: "redis", envs: ["R"] })))).toMatchObject({ expected: 2, invented: 0 }));

test("comparison lists each thing that got worse", () => {
  const good = score(label, right());
  expect(compare(good, good)).toEqual({ worse: [], better: [] });
  expect(compare(good, after((r) => r.resources.pop())).worse).toEqual(["resource postgres DB: found -> missed"]);
  expect(compare(good, after((r) => r.resources.push({ ...r.resources[0]!, type: "redis", envs: ["X"] }))).worse).toEqual(["resource redis X: absent -> invented"]);
  expect(compare(good, after((r) => (r.services[0]!.portEnvs = []))).worse[0]).toContain("variables now wrong");
  expect(compare(after((r) => r.resources.pop()), good).better).toHaveLength(1);
});
