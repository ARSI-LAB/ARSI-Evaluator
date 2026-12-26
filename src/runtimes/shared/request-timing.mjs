import { randomUUID } from "node:crypto";

// Loaded by the standalone Pi bundle and by CLI relay launchers. Never retain payloads.
// A snapshot is cumulative. Continuous output is sampled without per-frame I/O or timers.
const PROGRESS_INTERVAL_MS = 5000;
export function startTiming(source, emit, { retryOf, retryWaitMs, compactions, piTurn, agentStart } = {}) {
  const startedAt = Date.now();
  const start = performance.now();
  const elapsed = () => Math.round((performance.now() - start) * 1000) / 1000;
  const state = {
    id: randomUUID(), source, revision: 0, startedAt, status: "running",
    stream: source === "pi" ? "events" : "unknown",
    ...(source === "pi" && piTurn && { piTurn, agentOffsetMs: Math.round((start - (agentStart ?? start)) * 1000) / 1000 }),
    ...(retryOf && { retryOf }), ...(retryWaitMs !== undefined && { retryWaitMs }),
    ...(compactions && { compactions }),
  };

  let lastProgress = 0;
  function send() {
    state.revision++;
    try { emit({ ...state, ...(state.gaps && { gaps: state.gaps.slice() }) }); }
    catch { /* Optional diagnostics cannot abort or delay a provider response. */ }
  }
  send();
  return {
    id: state.id,
    start,
    headers(status, stream) {
      state.headersMs = elapsed();
      state.httpStatus = status;
      state.stream = stream;
    },
    // One call for each decoded protocol frame, even when it has several output kinds.
    chunk(reasoning, text, tool) {
      if (state.status !== "running" || state.stream === "none") return;
      if (!reasoning && !text && !tool) {
        state.firstChunkMs ??= elapsed();
        return;
      }
      const now = elapsed();
      state.firstChunkMs ??= now;
      let changed = false;
      if (reasoning && state.firstReasoningMs === undefined) { state.firstReasoningMs = now; changed = true; }
      if (text && state.firstTextMs === undefined) { state.firstTextMs = now; changed = true; }
      if (tool && state.firstToolMs === undefined) { state.firstToolMs = now; changed = true; }
      state.ttftMs ??= now;
      if (state.stream === "events") {
        if (state.lastOutputMs !== undefined) {
          const gap = Math.round((now - state.lastOutputMs) * 1000) / 1000;
          const buckets = state.gaps ??= Array(12).fill(0);
          const bucket = gap <= 1 ? 0 : Math.min(11, Math.ceil(Math.log2(gap)));
          buckets[bucket]++;
          if (state.maxGapMs === undefined || gap > state.maxGapMs) {
            state.maxGapMs = gap;
            state.maxGapAtMs = state.lastOutputMs;
          }
        }
        state.lastOutputMs = now;
        state.chunks = (state.chunks ?? 0) + 1;
      }
      if (changed || state.stream === "events" && now - lastProgress >= PROGRESS_INTERVAL_MS) {
        lastProgress = now;
        send();
      }
    },
    finish(status, usage = {}) {
      if (state.status !== "running") return;
      state.durationMs = elapsed();
      state.status = status;
      for (const key of ["inputTokens", "outputTokens", "cachedTokens", "cacheWriteTokens", "reasoningTokens"]) {
        if (Number.isSafeInteger(usage[key]) && usage[key] >= 0) state[key] = usage[key];
      }
      if (Number.isFinite(usage.costUsd) && usage.costUsd >= 0) state.costUsd = usage.costUsd;
      if (usage.truncated) state.truncated = true;
      if (usage.answerCandidate && state.piTurn && status === "completed" && state.firstToolMs === undefined)
        state.answerCandidate = true;
      send();
    },
  };
}
