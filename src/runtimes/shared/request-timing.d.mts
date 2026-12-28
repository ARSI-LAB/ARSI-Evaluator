import type { ModelObserver, ModelRequest } from "../../core/contracts/observations.js";

type TimingInfo = Pick<ModelRequest, "retryOf" | "retryWaitMs" | "compactions" | "piTurn"> & { agentStart?: number };
type Usage = Pick<ModelRequest, "inputTokens" | "outputTokens" | "cachedTokens" | "cacheWriteTokens" | "reasoningTokens" | "costUsd" | "truncated" | "answerCandidate">;

export function startTiming(source: ModelRequest["source"], emit: ModelObserver, info?: TimingInfo): {
  id: string;
  start: number;
  headers(status: number, stream: ModelRequest["stream"]): void;
  chunk(reasoning: boolean, text: boolean, tool: boolean): void;
  finish(status: Exclude<ModelRequest["status"], "running">, usage?: Usage): void;
};
