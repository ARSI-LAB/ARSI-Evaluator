import type { ExperimentCommands } from "../../../../core/contracts/experiment-commands.js";
import { agentXEndpoint } from "../../drivers/agentx-replay.js";
import type { AgentXConfig } from "./agentx-benchmark.js";

export const previewAgentX: NonNullable<ExperimentCommands<AgentXConfig>["inspect"]> = (config, { experiment, origins }) => {
  const args = config.nativeArgs;
  if (!args) return;
  const { driver: solver } = experiment.components;
  if (!solver) throw new TypeError("Missing inference driver");
  const model = solver.service ? experiment.services[solver.service] : undefined;
  if (!model?.endpoint) throw new Error("AgentX preview requires a service endpoint");
  const endpoint = agentXEndpoint(model.endpoint);
  return { executable: "agentx profile", arguments: args, actualCommandArtifact: "native-command.json",
    plannedCommands: (config.nativeConcurrency ? [null] : config.concurrency).map(batch => ({
      point: batch === null ? "configured" : "c" + batch,
      argv: ["agentx", "profile", "--scenario", "agentx", "--url", endpoint.url, "--endpoint", endpoint.endpoint,
        "--model", model.name, "--tokenizer", String(solver.config.tokenizer ?? "<resolved-tokenizer>"), "--output-artifact-dir", "<phase-artifacts>",
        "<harness-defaults>", ...args, ...(batch === null || args.some(a => a.split("=")[0] === "--concurrency") ? [] : ["--concurrency", String(batch)]), "<telemetry-options>"] })),
    ...(solver.service ? { service: solver.service } : {}), concurrency: config.nativeConcurrency ? "configured" : config.concurrency,
    managed: ["service", "credentials", "output directory", "scenario"],
    sources: Object.fromEntries(Object.entries(origins).filter(([key]) => key === "target" || ["benchmark.config.nativeArgs",
      "benchmark.config.measurementMode", "benchmark.config.concurrency"].includes(key))) };
};
