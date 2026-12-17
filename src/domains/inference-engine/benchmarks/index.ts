import { reporting } from "../reporting.js";
import { driverContract } from "../contracts.js";
import { inferenceCodec } from "../result.js";
import { inferenceConfiguration } from "../configuration.js";
import { registerDrivers } from "../drivers/inference-drivers.js";
import { inferenceProtocol } from "./protocol.js";
import { previewAgentX } from "./agentx/command-preview.js";
import { diagnoseServiceWorkload } from "./shared/command-diagnostics.js";
import type { Context } from "@deepseek-ai/cordis";
import { RecommendationBenchmark } from "./recommendation/benchmark.js";
import { parseRecommendationConfig } from "./recommendation/config.js";
import { AgentXBenchmark, parseAgentXConfig } from "./agentx/agentx-benchmark.js";
import { rejectLocalDatasetTransport } from "../../shared/benchmarks/local-data.js";
import { readProfileDirectory } from "../../../infrastructure/profiles/read.js";

export async function apply(ctx: Context): Promise<void> {
  registerDrivers(ctx);
  ctx.evaluator.registerDomain({ name: "infer-engine", version: "3", reporting,
    diagnostics: { requirements({ benchmark }) {
      return { host: benchmark.name === "agentx" && !benchmark.config.localPath ? ["huggingface"] : [] };
    } },
    components: { driver: { contract: driverContract, runtime: true, service: "auto" } },
    results: { codec: inferenceCodec }, execution: { create: inferenceProtocol }, configuration: inferenceConfiguration,
  });
  for (const profile of await readProfileDirectory(new URL("./profiles/", import.meta.url))) ctx.evaluator.registerProfile(profile);
  ctx.evaluator.register("benchmark", "recommendation", parseRecommendationConfig, (config, runtime) =>
    new RecommendationBenchmark(config, runtime.resolvePath), undefined, { doctor: diagnoseServiceWorkload });
  ctx.evaluator.register("benchmark", "agentx", parseAgentXConfig, (config, runtime) =>
    new AgentXBenchmark({ ...config, cacheDir: runtime.resolvePath(config.cacheDir),
      ...(config.localPath === undefined ? {} : { localPath: runtime.resolvePath(config.localPath) }) }, runtime.environmentName ?? "local", undefined, runtime.network),
    { nodeLocal: { cacheDir: "cache" }, secretFields: ["hfToken"], validate: rejectLocalDatasetTransport },
    { doctor: diagnoseServiceWorkload, inspect: previewAgentX });
}
