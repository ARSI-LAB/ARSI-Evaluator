import { randomUUID } from "node:crypto";
import { startModelRelay } from "../../../runtimes/shared/assets/model-relay.mjs";
import { usageSnapshot, withModelUsage } from "../../../runtimes/shared/model-usage.js";
import { TrajectoryWriter } from "../../../core/artifacts/trajectory.js";
import type { Solver } from "../contracts/solver.js";
import type { AttemptContext } from "../../../core/contracts/component.js";
import type { PublicTask } from "../contracts/task.js";
import type { JsonValue } from "../../../core/contracts/task.js";
import type { EnvironmentSession, RuntimeRequirement } from "../../../core/contracts/environment.js";
import type { SolveResult } from "../contracts/result.js";
import type { ModelConfig, RuntimeAuth } from "../../../core/contracts/config.js";
import { expectRecord, rejectUnknown } from "../../../core/validation/input.js";
import { redactEvidence, formatError } from "../../../core/errors/diagnostics.js";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chatLogprobsEndpoint, requestChatLogprobs, type ChatLogprobsParameters } from "../../../infrastructure/models/chat-logprobs.js";

export function parseChoiceLogprobsConfig(value: unknown): ChatLogprobsParameters {
  const config = expectRecord(value, "choice-logprobs");
  rejectUnknown(config, ["topLogprobs", "thinking"], "choice-logprobs");
  const topLogprobs = config.topLogprobs ?? 20;
  if (typeof topLogprobs !== "number" || !Number.isInteger(topLogprobs) || topLogprobs < 1 || topLogprobs > 20)
    throw new TypeError("choice-logprobs.topLogprobs must be an integer between 1 and 20");
  const thinking = config.thinking ?? "omit";
  if (thinking !== "disabled" && thinking !== "omit") throw new TypeError("choice-logprobs.thinking must be disabled or omit");
  return { topLogprobs, thinking };
}

export class ChoiceLogprobsSolver implements Solver {
  constructor(private readonly config: ChatLogprobsParameters, private readonly model: ModelConfig, private readonly auth: RuntimeAuth,
    environmentName: string | undefined) {
    if (environmentName !== "local") throw new TypeError("choice-logprobs requires environment: local; requests execute in the worker process");
    if (model.endpoint === null || model.api !== "openai-completions") throw new TypeError("choice-logprobs requires an explicit OpenAI Chat Completions service");
    chatLogprobsEndpoint(model.endpoint);
  }
  requirements(): RuntimeRequirement[] { return []; }
  async solve(input: PublicTask, _session: EnvironmentSession, context: AttemptContext): Promise<SolveResult> {
    context.signal.throwIfAborted();
    await mkdir(context.paths.execution, { recursive: true });
    const writer = new TrajectoryWriter(join(context.paths.execution, "trajectory.json"), context.key, 256, "choice-logprobs");
    let sequence = 0;
    const append = async (type: string, data: JsonValue) => {
      const safe = redactEvidence(data, [this.auth.value]);
      const event = { schemaVersion: 1, key: context.key, seq: ++sequence, at: new Date().toISOString(), type, data: safe };
      await writer.append(type, safe, true, event);
      await appendFile(join(context.paths.execution, "session.jsonl"), JSON.stringify(event) + "\n", { encoding: "utf8", mode: 0o600, flush: type === "end" });
    };
    // Observe each HTTP attempt below the client's retry boundary. The
    // answer step itself belongs only to the final successful response.
    const token = randomUUID();
    const baseUrl = chatLogprobsEndpoint(this.model.endpoint ?? "").slice(0, -"/chat/completions".length);
    const relay = await startModelRelay({ api: "openai-completions", baseUrl, token, apiKey: this.auth.value,
      captureUsage: true, outputDir: context.paths.execution });
    try {
      await append("start", { unitId: input.id, prompt: input.prompt, model: this.model.name, parameters: this.config });
      context.activity?.({ message: "Requesting answer token log probabilities", lines: [] });
      const result = await requestChatLogprobs({ ...this.model, endpoint: relay.endpoint }, { ...this.auth, value: token },
        input.prompt, this.config, context.signal, [this.auth.value]);
      const finalText = this.auth.value ? result.text.replaceAll(this.auth.value, "[redacted]") : result.text;
      const observations = redactEvidence(result.evidence, [this.auth.value]);
      await append("message", { role: "assistant", content: result.text, usage: { ...result.usage }, observations });
      const solve = withModelUsage({ finalText, usage: result.usage, observations }, usageSnapshot(await relay.finish()));
      await append("usage", { ...solve.usage, authoritative: true });
      await append("end", { status: "completed", finalText });
      return solve;
    } catch (error) {
      try {
        await append("error", { message: formatError(error, [this.auth.value]) });
        await append("end", { status: "failed" });
      } catch (recordingError) {
        throw new AggregateError([error, recordingError], "Probability request failed and its trajectory could not be recorded");
      }
      throw error;
    } finally { relay.close(); await writer.close(); }
  }
}
