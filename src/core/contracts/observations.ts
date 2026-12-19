import type { AttemptKey } from "./result.js";

/** Cumulative request snapshots. A revision can replace a missed earlier one. */
export type ModelRequest = {
  id: string;
  revision: number;
  source: "pi" | "relay";
  startedAt: number;
  status: "running" | "completed" | "error" | "cancelled" | "interrupted";
  stream: "unknown" | "events" | "prefix" | "none";
  /** One Pi session, counted from one. Offset uses the runner's monotonic clock. */
  piTurn?: number;
  agentOffsetMs?: number;
  /** An assistant stop without a tool call. Only the last sealed turn can be the final response. */
  answerCandidate?: true;
  retryOf?: string;
  retryWaitMs?: number;
  httpStatus?: number;
  headersMs?: number;
  firstChunkMs?: number;
  firstReasoningMs?: number;
  firstTextMs?: number;
  firstToolMs?: number;
  ttftMs?: number;
  lastOutputMs?: number;
  durationMs?: number;
  chunks?: number;
  /** Counts of effective inter-chunk gaps with inclusive upper bounds in ms. */
  gaps?: number[];
  maxGapMs?: number;
  maxGapAtMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
  truncated?: boolean;
  compactions?: number;
};

export type ModelObserver = (request: ModelRequest) => void;
export type RequestObservations = {
  schemaVersion: 1;
  key: AttemptKey;
  requests: ModelRequest[];
  dropped: number;
  reduced: number;
};
