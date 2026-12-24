import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { renameSync, writeFileSync } from "node:fs";

export const name = "evaluator-usage";

// The headless projection only exposes the parent session. The llm/stream
// waterfall also observes children, retries, compaction and session titles.
export function observeUsage(ctx, publish) {
  let requests = 0, reported = 0, inputTokens = 0, outputTokens = 0;
  const details = new Map();
  const checkpoint = () => {
    const usage = { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
    for (const [key, field] of details) if (field.covered === reported) usage[key] = field.sum;
    publish({ requests, reported, usage });
  };
  return ctx.on("llm/stream", async function* (_options, next) {
    requests++;
    checkpoint();
    // The consumer may terminate without resuming the generator. Persist
    // before yield, replacing only this stream's previous cumulative sample.
    let previous;
    for await (const chunk of next()) {
      if (chunk.type === "usage") {
        const sample = chunk.usage;
        const output = sample?.outputTokens;
        const input = sample?.totalTokens !== undefined ? sample.totalTokens - output :
          sample?.inputTokens + (sample?.cacheReadTokens ?? 0) + (sample?.cacheWriteTokens ?? 0);
        if (Number.isSafeInteger(input) && input >= 0 && Number.isSafeInteger(output) && output >= 0) {
          inputTokens += input - (previous?.input ?? 0);
          outputTokens += output - (previous?.output ?? 0);
          if (!previous) reported++;
          const current = { ...previous, input, output };
          for (const key of ["cacheReadTokens", "cacheWriteTokens", "reasoningTokens"]) {
            const value = sample[key];
            if (!Number.isSafeInteger(value) || value < 0 || value > (key === "reasoningTokens" ? output : input)) continue;
            const field = details.get(key) ?? { covered: 0, sum: 0 };
            if (previous?.[key] === undefined) field.covered++;
            field.sum += value - (previous?.[key] ?? 0);
            details.set(key, field);
            current[key] = value;
          }
          previous = current;
          checkpoint();
        }
      }
      yield chunk;
    }
  });
}

export function apply(ctx) {
  const sdkFile = process.env.EVALUATOR_DSH_SDK_USAGE;
  const directory = process.env.EVALUATOR_DSH_OUTPUT_DIR;
  const file = sdkFile ?? (directory && join(directory, "model-usage.json"));
  observeUsage(ctx, snapshot => {
    // The SDK reserves stdout for RPC. Its parent reads the last checkpoint.
    if (file) {
      const temp = file + "." + randomUUID();
      writeFileSync(temp, JSON.stringify(snapshot), { flag: "wx", mode: 0o600 });
      renameSync(temp, file);
    }
    if (!sdkFile && directory) {
      process.stdout.write(JSON.stringify({ type: "evaluator.model_usage", ...snapshot }) + "\n");
    }
  });
}
