import { NativeCodeSolver, parseNativeCodeConfig, type NativeCodeConfig } from "./native-code.js";
import type { HarnessBinding } from "../../../runtimes/shared/subscription.js";
import type { NativeRuntimeProvider } from "../../../runtimes/shared/native-solver-source.js";
import type { SkillSnapshot } from "./resources.js";

export function parseMiniMaxCodeConfig(value: unknown) {
  return parseNativeCodeConfig("minimaxcode", value);
}
export class MiniMaxCodeSolver extends NativeCodeSolver {
  constructor(
    binding: HarnessBinding,
    config: NativeCodeConfig,
    provider?: NativeRuntimeProvider,
    skills?: SkillSnapshot,
  ) {
    super("minimaxcode", binding, config, provider, skills);
  }
}
