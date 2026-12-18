import { expectNonEmptyString, expectRecord, rejectUnknown } from "../../core/validation/input.js";

export type WorkloadPreset = { scenario: string; fields: Record<string, string>; defaults: Record<string, unknown>; dataOnlyActions?: string[] };

export function workloadPresets(value: unknown): Record<string, WorkloadPreset> {
  return Object.fromEntries(Object.entries(expectRecord(value, "profile.evaluation.workloads")).map(([type, raw]) => {
    const preset = expectRecord(raw, type);
    rejectUnknown(preset, ["scenario", "fields", "defaults", "dataOnlyActions"], "workloads." + type);
    const fields = Object.fromEntries(Object.entries(expectRecord(preset.fields ?? {}, "fields")).map(([key, dest]) => {
      const path = expectNonEmptyString(dest, key);
      if (!path.split(".").every(part => /^[a-z][a-zA-Z0-9]*$/u.test(part) && !["prototype","constructor"].includes(part))) throw new TypeError("Invalid workload mapping " + path);
      return [key, path];
    }));
    const actions = preset.dataOnlyActions;
    if (actions !== undefined && (!Array.isArray(actions) || !actions.length || !fields.action))
      throw new TypeError("workloads." + type + ".dataOnlyActions requires an action field and a nonempty list");
    return [type, { scenario: expectNonEmptyString(preset.scenario, "scenario"), fields, defaults: expectRecord(preset.defaults ?? {}, "defaults"),
      ...(Array.isArray(actions) ? { dataOnlyActions: actions.map(action => expectNonEmptyString(action, "dataOnlyActions")) } : {}) }];
  }));
}
