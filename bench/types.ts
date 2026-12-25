export interface App {
  name: string;
  /**
   * `tuning` apps are the ones detectors were developed against. `test`, `fresh`, `final` and `nest` were labelled and locked before the
   * scanner saw them, in that order, so each one's first run is an unbiased score. After that they guard against
   * regressions.
   */
  set: "nest" | "final" | "fresh" | "test" | "tuning";
  repo: string;
  sha: string;
  root: string;
}

export interface Label {
  services: { kind: "web" | "worker"; entry: string; framework: string; portEnvs: string[]; phase: number; evidence: string[]; note?: string }[];
  resources: { type: string; envs: string[]; client: string; optional: boolean; phase: number; evidence: string[]; note?: string }[];
  other: { type: string; evidence: string[] }[];
  notNeeded: { what: string; why: string; evidence: string[] }[];
  doubts: string[];
}

/**
 * found: reported as certain. asked: reported as a question. missed: not reported.
 * invented: reported as certain, but not needed. wrong-question: asked about something not needed.
 * later: not needed until a later phase, so it never counts for or against.
 */
export type Outcome = "found" | "asked" | "missed" | "invented" | "wrong-question" | "later";

export interface Item {
  /** Stable name used to compare runs, such as "redis REDIS_URL". */
  id: string;
  group: "resource" | "service" | "bucket";
  outcome: Outcome;
  /** For matched items: are the variable names exactly right? */
  envsRight?: boolean;
  /** For matched items: does the finding point at a file the label cites? */
  placeRight?: boolean;
  detail: string;
}
