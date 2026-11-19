import type { Context } from "@deepseek-ai/cordis";
import type { ServiceBinding } from "../../../core/contracts/plugin.js";
import { workflowObject } from "../../../core/workflow/values.js";
import { expectNonEmptyString, rejectUnknown } from "../../../core/validation/input.js";

/** The endpoint is interpreted on the host that issues the measurement requests. */
export function requireMeasurementTarget(value: unknown): ServiceBinding {
  if (!value || typeof value !== "object" || !("model" in value) || !("auth" in value))
    throw new TypeError("Expected a measurement target");
  const model = workflowObject(value.model), auth = workflowObject(value.auth);
  if (typeof auth.value !== "string" || auth.reference !== null && typeof auth.reference !== "string")
    throw new TypeError("Invalid measurement credential binding");
  return { model: { name: expectNonEmptyString(model.name, "target.model"), endpoint: expectNonEmptyString(model.endpoint, "target.endpoint"),
    api: "openai-completions", provider: null }, auth: { value: auth.value, reference: auth.reference } };
}

export function registerMeasurementTarget(ctx: Context) {
  ctx.evaluator.registerResource({ type: "measurement.target", version: "1", apiVersion: 1, sharing: "shared",
    capabilities: ["measurement.target/v1"], resources: {},
    validateConfig(value) {
      const config = workflowObject(value);
      rejectUnknown(config, ["model", "endpoint", "apiKeyEnv"], "measurement.target");
      expectNonEmptyString(config.model, "target.model");
      const endpoint = new URL(expectNonEmptyString(config.endpoint, "target.endpoint"));
      if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password)
        throw new TypeError("Target requires an HTTP(S) endpoint and separate credentials");
      if (config.apiKeyEnv !== undefined) expectNonEmptyString(config.apiKeyEnv, "apiKeyEnv");
      return config;
    },
    credentials: config => typeof config.apiKeyEnv === "string" ? [config.apiKeyEnv] : [],
    async create(config, context) {
      const reference = typeof config.apiKeyEnv === "string" ? config.apiKeyEnv : null;
      const value = reference ? await context.runtime.credential(reference) : "";
      if (reference && !value) throw new Error("Missing credential " + reference);
      return { identity: {}, value: requireMeasurementTarget({ model: { name: config.model, endpoint: config.endpoint }, auth: { reference, value } }) };
    },
  });
}
