import type { AtifTrajectory } from "../../../core/artifacts/atif.js";
import { count, localId, record } from "./safety.js";

type Identity = { parentSession: string; parentCall: string; session: string; response: string };
type ChildResponse = Identity & {
  source: "native" | "acp";
  event: number;
  totalTokens: number | null;
  outcome: "success" | "error" | "unknown";
};

function tokens(value: unknown): number | null {
  if (!record(value) || value.cumulative === true || value.scope === "session") return null;
  const total = value.totalTokens ?? value.total_tokens;
  if (count(total)) return total;
  const input = value.inputTokens ?? value.prompt_tokens;
  const output = value.outputTokens ?? value.completion_tokens;
  if (count(input) && count(output) && count(input + output)) return input + output;
  // Anthropic messages report uncached input independently of cache reads and writes.
  if (count(value.input_tokens) && count(value.output_tokens)) {
    const read = value.cache_read_input_tokens ?? 0, write = value.cache_creation_input_tokens ?? 0;
    if (count(read) && count(write)) {
      const sum = value.input_tokens + value.output_tokens + read + write;
      if (count(sum)) return sum;
    }
  }
  return null;
}

/** No inference from the model name, text, event proximity alone or an inclusive session counter. */
export function childSessions(doc: AtifTrajectory, knownTotal: number | null) {
  const parents = new Map<string, number>();
  for (const step of doc.steps) for (const call of step.tool_calls ?? [])
    parents.set(call.tool_call_id, (parents.get(call.tool_call_id) ?? 0) + 1);
  const responses = new Map<string, ChildResponse>();
  const conflicts = new Set<string>();
  const active = new Map<string, Identity | null>();
  const concurrent = new Set<string>();
  let pending: ChildResponse | undefined;
  let unresolved = 0;
  function append(item: ChildResponse) {
    const key = item.response;
    const seen = responses.get(key);
    if (parents.get(item.parentCall) !== 1 || item.parentSession === item.session || conflicts.has(key)) {
      unresolved++;
      return;
    }
    if (seen && (seen.session !== item.session || seen.parentSession !== item.parentSession || seen.parentCall !== item.parentCall
      || seen.totalTokens !== null && item.totalTokens !== null && seen.totalTokens !== item.totalTokens)) {
      conflicts.add(key);
      responses.delete(key);
      unresolved++;
      return;
    }
    if (!seen || seen.totalTokens === null) responses.set(key, item);
  }
  for (const [index, event] of (doc.extra.native_events ?? []).entries()) {
    const previous = pending;
    pending = undefined;
    if (!record(event)) continue;
    const message = record(event.message) ? event.message : {};
    const params = record(message.params) ? message.params : {};
    const update = record(params.update) ? params.update : {};
    const meta = record(update._meta) ? update._meta : {};
    const lifecycle = record(meta.executionLifecycle) ? meta.executionLifecycle : {};
    const marker = update.sessionUpdate === "agent_message_chunk" && record(update.content) && update.content.text === "";
    if (previous && marker && !lifecycle.kind && params.sessionId === previous.parentSession
      && meta.parentToolCallId === previous.parentCall && meta.usage && !active.size)
      previous.totalTokens = tokens(meta.usage);
    if (previous) append(previous);
    if (marker && lifecycle.kind === "request" && localId(lifecycle.executionId)) {
      const response = lifecycle.executionId;
      const session = lifecycle.subagentId;
      const parentSession = params.sessionId;
      const parentCall = meta.parentToolCallId ?? lifecycle.parentToolCallId;
      if (lifecycle.phase === "started") {
        if (active.has(response)) {
          active.set(response, null);
          conflicts.add(response);
          unresolved++;
          continue;
        }
        if (active.size) {
          for (const id of active.keys()) concurrent.add(id);
          concurrent.add(response);
        }
        const resolved = localId(session) && localId(parentSession) && lifecycle.sessionId === parentSession && localId(parentCall);
        if (session && !resolved) unresolved++;
        active.set(response, resolved ? { session, parentSession, parentCall, response } : null);
      } else if (lifecycle.phase === "ended") {
        const identity = active.get(response);
        active.delete(response);
        const overlapped = concurrent.delete(response);
        if (!identity) continue;
        if (identity.parentSession !== parentSession || identity.session !== session || lifecycle.sessionId !== parentSession
          || parentCall !== undefined && identity.parentCall !== parentCall) { unresolved++; continue; }
        const outcome = lifecycle.outcome === "success" ? "success" : lifecycle.outcome === "error" ? "error" : "unknown";
        const item: ChildResponse = { ...identity, source: "acp", event: index, totalTokens: tokens(lifecycle.usage), outcome };
        if (item.totalTokens === null && outcome === "success" && !active.size && !overlapped) pending = item;
        else append(item);
      }
    }
    if (event.type === "assistant" && event.parent_tool_use_id) {
      const parentSession = event.parent_session_id;
      const session = event.session_id;
      const parentCall = event.parent_tool_use_id;
      const response = message.id;
      if (!localId(parentSession) || !localId(session) || !localId(parentCall) || !localId(response)) { unresolved++; continue; }
      append({ parentSession, session, parentCall, response, event: index, source: "native",
        totalTokens: tokens(message.usage), outcome: "unknown" });
    }
  }
  if (pending) append(pending);
  unresolved += [...active.values()].filter(Boolean).length;
  const items = [...responses.values()];
  const observed = items.filter(item => item.totalTokens !== null);
  const subtotal = observed.reduce((sum, item) => sum + (item.totalTokens ?? 0), 0);
  const consistent = count(subtotal) && (knownTotal === null || subtotal <= knownTotal);
  return {
    coverage: !items.length ? "unsupported" : unresolved || observed.length !== items.length || !consistent ? "partial" : "observed",
    sessions: items.length ? new Set(items.map(item => JSON.stringify([item.parentSession, item.session]))).size : null,
    responses: items, unresolved, totalTokens: knownTotal, attributedChildTokens: observed.length && consistent ? subtotal : null,
    unattributedTokens: knownTotal !== null && consistent ? knownTotal - subtotal : null, inconsistent: !consistent,
  };
}
