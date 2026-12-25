import type { Manifest } from "../core/manifest";

export interface PlanLine {
  action: "create" | "keep" | "connect" | "remove";
  what: string;
  detail: string;
}

export interface DeployPlan {
  lines: PlanLine[];
  /** Reasons the plan cannot be deployed, each with what fixes it. */
  problems: string[];
  /** Worth knowing, but nothing that stops a deploy. */
  warnings: string[];
  /** Names of secrets the user has to give a value for. */
  secrets: string[];
  /** Which variable of which service each of those goes in. */
  given?: { service: string; variable: string; secret: string }[];
  /** Generated files by path. Empty when there are problems. */
  files: Record<string, string>;
}

export interface Provider {
  name: string;
  plan(manifest: Manifest, options: { root: string; environment: string }): DeployPlan;
}
