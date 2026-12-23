import { NativeCodeSolver, parseNativeCodeConfig, type NativeCodeConfig } from "./native-code.js";
import type { HarnessBinding } from "../../../runtimes/shared/subscription.js";
import type { NativeRuntimeProvider } from "../../../runtimes/shared/native-solver-source.js";
import type { SkillSnapshot } from "./resources.js";

export function parseKimiCodeConfig(value: unknown) {
  return parseNativeCodeConfig("kimicode", value);
}
export class KimiCodeSolver extends NativeCodeSolver {
  constructor(
    binding: HarnessBinding,
    config: NativeCodeConfig,
    provider?: NativeRuntimeProvider,
    skills?: SkillSnapshot,
  ) {
    super("kimicode", binding, config, provider, skills);
  }
}
