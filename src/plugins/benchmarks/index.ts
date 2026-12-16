import type { Context } from "@deepseek-ai/cordis";
import { apply as agentHarness } from "../../domains/harness/benchmarks/index.js";
import { apply as inferenceEngine } from "../../domains/inference-engine/benchmarks/index.js";
import { apply as operator } from "../../domains/operator/benchmarks/index.js";
export const inject = ["evaluator"];
export async function apply(ctx: Context): Promise<void> {
  await agentHarness(ctx);
  await inferenceEngine(ctx);
  await operator(ctx);
}
