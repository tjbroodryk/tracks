import type { Part } from "./connection";

/**
 * high: the code proves it. medium: likely, so the user is asked. low: listed but left out unless chosen.
 */
export type Confidence = "high" | "medium" | "low";

/** The type of a plugin's resource, such as "postgres". */
export type ResourceType = string;
export type Framework = "express" | "hono" | "nestjs";

/** A place in the user's code. `file` is relative to the scanned folder and `line` counts from 1. */
export interface Site {
  file: string;
  line: number;
  /** The package or call that was seen, such as "pg" or "bullmq". */
  via: string;
}

export interface ResourceFinding {
  type: ResourceType;
  confidence: Confidence;
  /** Names of the environment variables that make up the address. Never their values. */
  envs: string[];
  /** What each of those variables holds, so that a local database can fill them in. */
  parts: Record<string, Part>;
  sites: Site[];
  /** Entry files of the processes that use it. */
  usedBy: string[];
  /** Parts of the address that could not be traced to a variable. */
  unresolved: string[];
  /** Set when the user has to decide something. */
  question?: string;
}

export interface ServiceFinding {
  kind: "web" | "worker";
  entry: string;
  framework: Framework | "bullmq" | "bull";
  confidence: Confidence;
  portEnvs: string[];
  sites: Site[];
  question?: string;
}

/** Any other environment variable the app reads: a setting or a secret whose value only the user knows. */
export interface SettingFinding {
  name: string;
  required: boolean;
  /** The code has its own value for when it is missing. One that only works on the developer's machine does not count. */
  fallback: boolean;
  sites: Site[];
  usedBy: string[];
}

export interface ScanResult {
  services: ServiceFinding[];
  resources: ResourceFinding[];
  settings: SettingFinding[];
  /** Entry files the scan started from. */
  entries: string[];
  filesScanned: number;
  /** Things the scanner knows it could not follow. */
  warnings: string[];
}
