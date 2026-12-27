import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { startModelRelay } from "./model-relay.mjs";

// One control pipe per Python runner. EOF also releases the listener when the
// parent is killed. Never pass credentials in the subprocess command line.
const input = createInterface({ input: process.stdin });
const lines = input[Symbol.asyncIterator]();
const { baseUrl, apiKey, drainNonstreamMs } = JSON.parse((await lines.next()).value);
const token = randomUUID();
const relay = await startModelRelay({
  outputDir: process.env.EVALUATOR_RELAY_OUTPUT_DIR,
  api: "openai-completions", baseUrl: baseUrl.replace(/\/$/u, ""), apiKey, token, captureUsage: true, drainNonstreamMs,
});
try {
  process.stdout.write(JSON.stringify({ endpoint: relay.endpoint, token }) + "\n");
  await lines.next();
  process.stdout.write(JSON.stringify(await relay.finish()) + "\n");
} finally {
  relay.close();
  input.close();
}
