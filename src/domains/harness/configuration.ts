import { expectPositiveInteger, expectPositiveNumber, rejectUnknown } from "../../core/validation/input.js";
import type { ProtocolConfiguration } from "../../config/profile-schema.js";
import type { PhaseTimeoutOverrides } from "./contracts/task.js";

export type HarnessOptions = PhaseTimeoutOverrides & {
  scoreAfterSolveTimeout?: boolean;
  includeTaskAnswer?: boolean;
};

/** The public document and the wire require whole seconds. Internal execution can use a smaller budget. */
export function harnessOptions(input: Record<string, unknown> = {}, wholeSeconds = false): HarnessOptions {
  rejectUnknown(input, ["solveTimeoutSeconds", "verifyTimeoutSeconds", "scoreAfterSolveTimeout", "includeTaskAnswer"], "evaluation");
  const options: HarnessOptions = {};
  const positive = wholeSeconds ? expectPositiveInteger : expectPositiveNumber;
  for (const name of ["solveTimeoutSeconds", "verifyTimeoutSeconds"] as const)
    if (input[name] !== undefined) options[name] = positive(input[name], "evaluation." + name);
  for (const name of ["scoreAfterSolveTimeout", "includeTaskAnswer"] as const) {
    const value = input[name];
    if (value === undefined) continue;
    if (typeof value !== "boolean") throw new TypeError("evaluation." + name + " must be a boolean");
    if (name !== "includeTaskAnswer" || value) options[name] = value;
  }
  return options;
}

export const harnessConfiguration: Pick<ProtocolConfiguration, "normalize" | "validateOptions"> = {
  normalize({ evaluation }) {
    const { solver, verifier, ...fields } = evaluation;
    const options = harnessOptions(fields, true);
    return {
      components: { ...(solver === undefined ? {} : { solver }), ...(verifier === undefined ? {} : { verifier }) },
      ...(Object.keys(options).length && { protocolOptions: options }),
    };
  },
  validateOptions(options) { harnessOptions(options, true); },
};
