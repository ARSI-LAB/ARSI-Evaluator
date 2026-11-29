import { savedMeasurements } from "./saved.js";
import type { Context } from "@deepseek-ai/cordis";
import { readWorkflowCollection } from "../../../core/workflow/collections.js";
import { jsonPort, workflowObject } from "../../../core/workflow/values.js";
import { expectNonEmptyString, rejectUnknown } from "../../../core/validation/input.js";
import { measurementPort } from "./common.js";

export function registerMeasurementSummary(ctx: Context) {
  ctx.evaluator.registerStep(savedMeasurements);
  ctx.evaluator.registerStep({ type: "measurement.summary", version: "1", apiVersion: 1, effects: "read",
    inputs: { measurements: measurementPort() }, outputs: { rows: jsonPort() }, resources: {},
    validateConfig(value) {
      const config = workflowObject(value);
      rejectUnknown(config, ["fields", "from"], "measurement.summary");
      if (config.from !== undefined && config.from !== "values" && config.from !== "collectors" && config.from !== "summary")
        throw new TypeError("summary.from must be values, collectors or summary");
      if (!Array.isArray(config.fields)) throw new TypeError("summary.fields must be an array of JSON pointers");
      for (const field of config.fields) if (!expectNonEmptyString(field, "field").startsWith("/")) throw new TypeError("Use /field or /nested/field");
      return config;
    },
    async execute(inputs, config, context) {
      const points = await readWorkflowCollection(inputs.measurements!, context.artifacts);
      return { rows: points.map(point => {
        const row = workflowObject(point);
        const values = Object.fromEntries((config.fields as string[]).map(field => {
          let value = row[String(config.from ?? "values")];
          for (const key of field.slice(1).split("/").map(key => key.replaceAll("~1", "/").replaceAll("~0", "~"))) {
            value = value !== null && typeof value === "object" && Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
          }
          return [field, value ?? null];
        }));
        return { conditions: row.conditions ?? {}, values };
      }) };
    },
    report: { async rebuild(_config, context) {
      const latest = new Map(context.record.steps.filter(step => step.path.replace(/\[[0-9a-f]{16}\]/g, "") === context.path)
        .map(step => [step.path, step]));
      const rows = [...latest.values()].flatMap(step => step.status === "completed" && Array.isArray(step.outputs.rows) ? step.outputs.rows : []);
      return rows.length ? "## Measurement summary\n\n```json\n" + JSON.stringify(rows, null, 2) + "\n```\n" : "No completed measurement summary.\n";
    } },
  });
}
