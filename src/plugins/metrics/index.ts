import type { Context } from "@deepseek-ai/cordis";
import { expectRecord, rejectUnknown } from "../../core/validation/input.js";
import { PatchScoreMetrics } from "../../domains/harness/metrics/patch-score.js";
import { SuccessRateMetrics } from "./success-rate.js";
import { DurationMetrics } from "./duration.js";
import { UsageMetrics } from "./usage.js";
import { HarborScoreMetrics, parseHarborScoreConfig } from "../../domains/harness/metrics/harbor-score.js";
import { AgentXPerformanceMetrics } from "../../domains/inference-engine/metrics/agentx-performance.js";
import { QualityScoreMetrics } from "../../domains/harness/metrics/quality-score.js";
import { KernelMetrics } from "../../domains/operator/metrics/kernel.js";
import { RecommendationProfilingMetrics } from "../../domains/inference-engine/metrics/recommendation-profiling.js";
import { RecommendationPerformanceMetrics, parseRecommendationMetrics } from "../../domains/inference-engine/metrics/recommendation-performance.js";

export const inject = ["evaluator"];
export function apply(ctx: Context): void {
  ctx.evaluator.register("metrics", "harbor-score", parseHarborScoreConfig, config => new HarborScoreMetrics(config));
  const empty = (value: unknown) => {
    const config = expectRecord(value, "plugin config");
    rejectUnknown(config, [], "plugin config");
    return {};
  };
  ctx.evaluator.register("metrics", "patch-score", empty, () => new PatchScoreMetrics());
  ctx.evaluator.register("metrics", "success-rate", empty, () => new SuccessRateMetrics());
  ctx.evaluator.register("metrics", "duration", empty, () => new DurationMetrics());
  ctx.evaluator.register("metrics", "usage", empty, () => new UsageMetrics());
  ctx.evaluator.register("metrics", "agentx-performance", empty, () => new AgentXPerformanceMetrics());
  ctx.evaluator.register("metrics", "quality-score", empty, () => new QualityScoreMetrics());
  ctx.evaluator.register("metrics", "kernel", empty, () => new KernelMetrics());
  ctx.evaluator.register("metrics", "recommendation-profiling", empty, () => new RecommendationProfilingMetrics());
  ctx.evaluator.register("metrics", "recommendation-performance", parseRecommendationMetrics, config => new RecommendationPerformanceMetrics(config));
}
