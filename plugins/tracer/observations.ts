import { isHarnessPreview, isModelRequest, publicEvidenceText, type AttemptKey, type HarnessPreview, type RequestObservations } from "arsi-evaluator";

export type ObservationBatch = RequestObservations & {
  sealed: boolean;
  activeSince?: number;
  previews?: HarnessPreview[];
};

const natural = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const id = (value: unknown): value is string => typeof value === "string" && !!value && value.length <= 4096 && !/[\u0000-\u001f]/u.test(value);
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** Only a dataset identifier is public. Source metadata can also contain paths and private files. */
export function datasetLabel(source: unknown): string | undefined {
  const value = object(source) && object(source.metadata) && source.metadata.dataset;
  return typeof value === "string" && /^[\w-][\w.-]{0,95}(?:@[\w.-]{1,48})?$/u.test(value)
    && publicEvidenceText(value) === value ? value : undefined;
}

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
  const previews = value.previews;
  if (previews !== undefined && (value.sealed || !Array.isArray(previews) || !previews.length || previews.length > 256 ||
      !previews.every(isHarnessPreview))) throw new Error("Invalid evidence preview");
  const requests = value.requests.map((item: unknown) => {
    if (!isModelRequest(item) || (value.sealed && item.status === "running") || ids.has(item.id))
      throw new Error("Invalid model request");
    ids.add(item.id);
    return item;
  });
  return { schemaVersion: 1, key: attemptKey(value.key), requests, dropped: value.dropped, reduced: value.reduced, sealed: value.sealed,
    ...(previews && { previews }),
    ...(value.activeSince !== undefined && { activeSince: value.activeSince }) };
}
