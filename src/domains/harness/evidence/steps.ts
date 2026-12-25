import type { AtifStep, AtifTrajectory } from "../../../core/artifacts/atif.js";
import { clip, count, localId, publicText } from "./safety.js";
import { toolStatus } from "./tools.js";
import { rejectRead } from "../../../plugins/stores/evidence-reader.js";

export type EvidencePage = { offset?: number; limit?: number };
export type StepQuery = EvidencePage & { ref?: string; fromStep?: number; throughStep?: number; callId?: string;
  maxBytes?: number; messages?: boolean; toolArguments?: boolean; toolOutputs?: boolean };
export type EvidenceRange = { offset?: number; maxBytes?: number };

export function page<T>(items: readonly T[], options: EvidencePage) {
  const { offset = 0, limit = 25 } = options;
  if (!count(offset) || !count(limit) || !limit || limit > 100) rejectRead("invalid_query");
  return { items: items.slice(offset, offset + limit), total: items.length, offset,
    nextOffset: offset + limit < items.length ? offset + limit : null };
}

/** Apply the byte limit to the serialized page, including its metadata and continuation. */
export function boundedPage<T>(rows: readonly T[], options: EvidencePage & EvidenceRange, envelope: object) {
  const { maxBytes = 65536 } = options;
  if (!count(maxBytes) || maxBytes < 512 || maxBytes > 256 * 1024) rejectRead("invalid_query");
  const result = page(rows, options);
  let used = Buffer.byteLength(JSON.stringify({ ...envelope, ...result, items: [] })) + 16;
  for (const [index, row] of result.items.entries()) {
    used += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (used <= maxBytes) continue;
    if (index === 0) rejectRead("too_large");
    result.items.length = index;
    result.nextOffset = result.offset + index;
    break;
  }
  return result;
}

export function snippet(value: string, options: EvidenceRange) {
  const { offset = 0, maxBytes = 4096 } = options;
  if (!count(offset) || !count(maxBytes) || !maxBytes || maxBytes > 65536) rejectRead("invalid_query");
  const text = publicText(value);
  if (offset > text.length) rejectRead("invalid_query");
  const content = clip(text.slice(offset, offset + maxBytes), maxBytes);
  const next = offset + content.length;
  if (!content && next < text.length) rejectRead("invalid_query");
  return { text: content, offset, status: next < text.length ? "truncated" : "ok", nextOffset: next < text.length ? next : null };
}

function text(value: AtifStep["message"]) {
  return typeof value === "string" ? value : value.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
}

export function readStepPage(doc: AtifTrajectory, query: StepQuery, envelope: object, answers = false) {
  const { fromStep = 1, throughStep = Number.MAX_SAFE_INTEGER, callId, maxBytes = 65536 } = query;
  if ([query.messages, query.toolArguments, query.toolOutputs].some(value => value !== undefined && typeof value !== "boolean"))
    rejectRead("invalid_query");
  if (!count(fromStep) || !fromStep || !count(throughStep) || throughStep < fromStep || callId !== undefined && !localId(callId)
    || !count(maxBytes) || maxBytes < 512 || maxBytes > 256 * 1024) rejectRead("invalid_query");
  const selection = doc.steps.filter(step => step.step_id >= fromStep && step.step_id <= throughStep
    && (callId === undefined || step.tool_calls?.some(call => call.tool_call_id === callId)));
  const selected = page(selection, query);
  function project(step: AtifStep) {
    const results = step.observation?.results ?? [];
    const name = step.extra?.evaluation_step;
    return { stepId: step.step_id, source: step.source, timestamp: new Date(step.timestamp).toISOString(), ...(localId(name) && { benchmarkStep: name }),
      ...(query.messages && (step.source === "user" || answers && step.source === "agent") && { message: snippet(text(step.message), {}),
        ...(step.source === "user" && { origin: "observed_input" }) }),
      ...(step.tool_calls && { calls: step.tool_calls.filter(call => !callId || call.tool_call_id === callId).map(call => {
        const matches = results.filter(item => item.source_call_id === call.tool_call_id);
        const result = matches.length === 1 ? matches[0] : undefined;
        return { id: localId(call.tool_call_id) ? call.tool_call_id : null,
          name: localId(call.function_name) ? call.function_name : null,
          status: result ? toolStatus(result.extra) : matches.length ? "unknown" : "missing",
          ...(query.toolArguments && { arguments: snippet(JSON.stringify(call.arguments), {}) }),
          ...(query.toolOutputs && result && { output: snippet(text(result.content), {}) }) };
      }) }) };
  }
  const items: ReturnType<typeof project>[] = [];
  const response = { trajectoryId: doc.trajectory_id, complete: doc.extra.complete, offset: selected.offset,
    total: selected.total, items, nextOffset: selected.nextOffset };
  let used = Buffer.byteLength(JSON.stringify({ ...envelope, ...response })) + 24;
  for (const step of selected.items) {
    const value = project(step);
    used += Buffer.byteLength(JSON.stringify(value)) + 1;
    if (used > maxBytes) {
      if (!items.length) rejectRead("too_large");
      response.nextOffset = response.offset + items.length;
      break;
    }
    items.push(value);
  }
  return response;
}
