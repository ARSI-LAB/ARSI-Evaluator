import { isModelRequest, type AttemptKey, type RequestObservations } from "arsi-evaluator";

export type ObservationBatch = RequestObservations & {
  sealed: boolean;
  activeSince?: number;
};

const natural = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const id = (value: unknown): value is string => typeof value === "string" && !!value && value.length <= 4096 && !/[\u0000-\u001f]/u.test(value);
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

export function attemptKey(value: unknown): AttemptKey {
  if (!object(value) || !id(value.runId) || !id(value.unitId) || !id(value.attemptId))
    throw new Error("Invalid observation identity");
  return { runId: value.runId, unitId: value.unitId, attemptId: value.attemptId };
}

export function observationBatch(value: unknown): ObservationBatch {
  if (!object(value) || value.schemaVersion !== 1 || !Array.isArray(value.requests) ||
      value.requests.length > 4096 || !natural(value.dropped) || !natural(value.reduced) || typeof value.sealed !== "boolean" ||
      (value.activeSince !== undefined && !natural(value.activeSince))) throw new Error("Invalid model observations");
  const ids = new Set<string>();
  const requests = value.requests.map((item: unknown) => {
    if (!isModelRequest(item) || (value.sealed && item.status === "running") || ids.has(item.id))
      throw new Error("Invalid model request");
    ids.add(item.id);
    return item;
  });
  return { schemaVersion: 1, key: attemptKey(value.key), requests, dropped: value.dropped, reduced: value.reduced, sealed: value.sealed,
    ...(value.activeSince !== undefined && { activeSince: value.activeSince }) };
}
