import type { RunIdentity } from "../contracts/result.js";

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

export function assertRunIdentity(value: unknown): asserts value is RunIdentity {
  const object = (item: unknown): item is Record<string, unknown> =>
    item !== null && typeof item === "object" && !Array.isArray(item);
  const exact = (item: unknown, keys: string[]) =>
    object(item) &&
    Object.keys(item).length === keys.length &&
    keys.every(key => {
      const field = item[key];
      return nonEmpty(field) && field.length <= 1024;
    });
  if (
    !object(value) ||
    Object.keys(value).some(key => !["evaluator", "runtime", "installation"].includes(key)) ||
    ("installation" in value && (!object(value.installation) ||
      !["managed", "source"].includes(String(value.installation.mode)) ||
      !["verified", "unverified"].includes(String(value.installation.status)) ||
      Object.entries(value.installation).some(([key, field]) => !nonEmpty(field) ||
        (!["mode", "status"].includes(key) && (!["sourceDigest", "productionDigest"].includes(key) || !/^sha256:[a-f0-9]{64}$/u.test(field)))))) ||
    !exact(value.evaluator, ["name", "version"]) ||
    !exact(value.runtime, ["node", "platform", "arch"])
  )
    throw new TypeError("Invalid run identity");
}
