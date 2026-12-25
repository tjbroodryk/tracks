import type { Address } from "../scanner/connection";
import type { Codebase } from "../scanner/codebase";
import type { CallInfo, Evaluator, ExternalValue } from "../scanner/evaluate";
import type { Framework, ResourceType } from "../scanner/types";

/** A call into a package: `new Pool(...)` is pkg "pg", members ["Pool"]. */
export interface PackageCall {
  callee: ExternalValue;
  call: CallInfo;
  isNew: boolean;
  evaluator: Evaluator;
  code: Codebase;
}

export interface Connection {
  type: ResourceType;
  address: Address;
  /** Set when the code does not prove what this is. */
  question?: string;
}

export interface Listener {
  framework: Framework;
  portEnvs: string[];
}

export interface Detector {
  name: string;
  /**
   * Method names to look at in calls written as `x.method()`. `new X()` and plain `fn()` calls are always looked at,
   * because imports can be renamed.
   */
  methods: string[];
  connection?(call: PackageCall): Connection | undefined;
  listener?(call: PackageCall): Listener | undefined;
  /** True when the call starts a queue consumer that has to stay running. */
  worker?(call: PackageCall): boolean;
  /** True when the call starts a process that may stay running, or may be a one-off script. */
  process?(call: PackageCall): boolean;
}
