import { classifyError } from "../../core/errors/classify.js";
import { EvaluatorError } from "../../core/errors/evaluator-error.js";

/** Root used by OpenAI-compatible inference services behind an optional path prefix. */
export function inferenceServiceRoot(endpoint: string): string {
  const url = new URL(endpoint);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new TypeError("Inference service requires a credential-free HTTP(S) endpoint");
  url.pathname = url.pathname.replace(/\/+$/u, "").replace(/\/(?:chat\/)?completions$/u, "").replace(/\/v1$/u, "") + "/";
  return url.href;
}

/** Classify a known service response before it crosses the generic execution boundary. */
export function inferenceHttpError(operation: string, status: number): EvaluatorError {
  const error = Object.assign(new Error(`Service ${operation} returned HTTP ${status}`), { status });
  const failure = classifyError(error, { phase: "execute", component: "model", operation });
  return new EvaluatorError(failure.code, failure.message, failure.details);
}
