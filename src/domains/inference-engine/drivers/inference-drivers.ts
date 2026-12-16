import { driverContract } from "../contracts.js";
import { resolveAgentXPython } from "../../../runtimes/agentx/runtime.js";
import { checkHostTelemetry } from "../../../runtimes/agentx/host-telemetry.js";
import { parseTelemetryConfig } from "../benchmarks/agentx/evidence/telemetry.js";
import { agentXTarget, recommendationTarget } from "./inference-targets.js";
import { AgentXReplayDriver, parseAgentXReplayConfig } from "./agentx-replay.js";
import { RecommendationDriver, parseRecommendationDriverConfig } from "./recommendation.js";
import type { Context } from "@deepseek-ai/cordis";
import { bindComponentService } from "../../../core/contracts/plugin.js";

export function registerDrivers(ctx: Context): void {
  ctx.evaluator.registerComponent(driverContract, "agentx-replay", parseAgentXReplayConfig, (config, runtime) => new AgentXReplayDriver(config, runtime), undefined, {
    binding: agentXTarget,
    async doctor(config, { experiment, signal, check }) {
      const environment = experiment.environment.name;
      if (environment === "local" && !config.loadNode)
        await check("AgentX Python", () => resolveAgentXPython(config.pythonExecutable, signal));
      const ascend = config.telemetry && parseTelemetryConfig(config.telemetry, experiment.hardware).ascend;
      if (["local", "docker"].includes(environment) && ascend && "mode" in ascend)
        await check("NPU host sampling control (no device queries)", () => checkHostTelemetry(signal, environment === "local" ? config.pythonExecutable : undefined));
    },
  });
  for (const engine of ["sglang", "vllm"] as const) {
    ctx.evaluator.registerComponent(driverContract, engine + "-gr", parseRecommendationDriverConfig, (config, runtime) =>
      new RecommendationDriver({ ...config, tokenizerPath: config.tokenizerPath === null ? null : runtime.resolvePath(config.tokenizerPath) }, bindComponentService(runtime), engine), undefined, { binding: recommendationTarget(engine) });
  }
}
