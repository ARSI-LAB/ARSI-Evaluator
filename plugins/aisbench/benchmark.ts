import type { EffectiveConfig } from "arsi-evaluator";
import { expectNonEmptyString } from "./validation.js";
import { aisbenchBaseUrl } from "./ssh/client.js";

export function validateAisbenchRun(config: EffectiveConfig, usesModel = true): asserts config is EffectiveConfig & { components: { driver: NonNullable<EffectiveConfig["components"]["driver"]> } } {
  if (config.components.driver?.name !== "aisbench-ssh" || config.components.verifier !== undefined)
    throw new TypeError("AISBench requires aisbench-ssh and has no correctness verifier");
  if (config.environment.name !== "local" || config.scheduler.name !== "local" || config.scheduler.config.concurrency !== 1)
    throw new TypeError("AISBench requires local environment and local scheduler concurrency=1");
  if (config.run.preparation?.mode === "pipeline") throw new TypeError("AISBench does not support pipeline preparation");
  if (!usesModel) return;
  validateAisbenchService(config, expectNonEmptyString(config.components.driver.service, "solver.service"));
}

export function validateAisbenchService(config: EffectiveConfig, name: string): void {
  const model = config.services[name];
  if (!model || model.api !== "openai-completions" || model.endpoint === null)
    throw new TypeError("AISBench requires an OpenAI Chat Completions endpoint");
  if (model.maxTokens !== undefined) throw new TypeError("Set output length in the AISBench workload or maxOutputTokens; remove services maxTokens");
  aisbenchBaseUrl(model.endpoint);
}
