import type { JsonValue } from "../core/contracts/task.js";

const SECRET_KEY = /(?:api[-_]?key|authorization|password|secret|token)/i;

export function redactSecrets(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value === null || typeof value !== "object") return value;

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, SECRET_KEY.test(key) ? "[redacted]" : redactSecrets(item)]),
  );
}

/** Configuration budgets and environment-variable names are public, never credential values. */
export function redactConfig(value: JsonValue, inference = false): JsonValue {
  if (Array.isArray(value)) return value.map(item => redactConfig(item, inference));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    const publicField = key === "maxTokens" && typeof item === "number" ||
      inference && ["inputTokens", "outputTokens", "sampleOutputTokens", "textTokens", "maxOutputTokens"].includes(key) && typeof item === "number" ||
      inference && ["tokenizer", "tokenizerPath", "tokenizerRevision"].includes(key) && typeof item === "string" ||
      /Env$/u.test(key) && typeof item === "string" && /^[A-Za-z_]\w*$/u.test(item);
    if (publicField) return [key, item];
    if (SECRET_KEY.test(key)) return [key, "[redacted]"];
    return [key, redactConfig(item, inference)];
  }));
}
