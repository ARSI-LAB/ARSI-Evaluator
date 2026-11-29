import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { StepDefinition } from "../../../core/contracts/workflow.js";
import { jsonPort, workflowObject } from "../../../core/workflow/values.js";
import { expectNonEmptyString, rejectUnknown } from "../../../core/validation/input.js";
import { measurementPort, saveMeasurements } from "./common.js";

const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/** Re-analyze a saved measurements.jsonl without opening any measurement resources. */
export const savedMeasurements: StepDefinition = {
  type: "measurement.read", apiVersion: 1, version: "1", effects: "read", inputs: {}, resources: {},
  outputs: { measurements: measurementPort(), digest: jsonPort("arsi.digest/v1") },
  validateConfig(value) {
    const config = workflowObject(value);
    rejectUnknown(config, ["file"], "measurement.read");
    return { file: expectNonEmptyString(config.file, "measurement file") };
  },
  async execute(_inputs, config, context) {
    const data = await readFile(context.runtime.resolvePath(String(config.file)), { signal: context.signal });
    const rows = data.toString("utf8").split(/\r?\n/).filter(Boolean).map((line, index) => {
      const row = workflowObject(JSON.parse(line), "measurement row " + (index + 1));
      if (!Object.hasOwn(row, "values")) throw new TypeError("Missing measurement values at row " + (index + 1));
      // Attached files remain in their source run. The new run owns only its copy of the readings.
      const { artifacts: _files, ...point } = row;
      return point;
    });
    return { measurements: await saveMeasurements(rows, context), digest: digest(data) };
  },
  async validateResume(outputs, config, context) {
    if (digest(await readFile(context.runtime.resolvePath(String(config.file)), { signal: context.signal })) !== outputs.digest)
      throw new Error("Saved measurements changed");
  },
};
