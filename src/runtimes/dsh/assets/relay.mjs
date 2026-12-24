import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startModelRelay } from "../../shared/assets/model-relay.mjs";

// DSH's Pi adapter drops provider reasoning and zero cache counts. Use a
// solve-local copy of the generated model patch, leaving the DSH home intact.
export async function relayModel(patch, outputDir) {
  const rows = JSON.parse(await readFile(patch, "utf8"));
  const provider = rows.find(row => row.id === "llm-pi-ai").config.providers["arsi-evaluator"];
  const token = randomUUID();
  const relay = await startModelRelay({ api: provider.api, baseUrl: provider.baseURL.replace(/\/+$/, ""),
    apiKey: process.env.ARSI_EVALUATOR_API_KEY, token, outputDir, captureUsage: true });
  const path = join(tmpdir(), "dsh-" + randomUUID() + ".patch.yaml");
  provider.baseURL = provider.api === "anthropic-messages" ? new URL(relay.endpoint).origin : relay.endpoint;
  try {
    await writeFile(path, JSON.stringify(rows), { flag: "wx", mode: 0o600 });
  } catch (error) {
    relay.close();
    throw error;
  }
  const bypass = [process.env.NO_PROXY ?? process.env.no_proxy, "127.0.0.1"].filter(Boolean).join(",");
  return {
    path, env: { ARSI_EVALUATOR_API_KEY: token, NO_PROXY: bypass, no_proxy: bypass },
    finish: () => relay.finish(),
    async close() {
      relay.close();
      await rm(path, { force: true });
    },
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const index = args.indexOf("--patch") + 1;
  const relay = await relayModel(args[index], process.env.EVALUATOR_DSH_OUTPUT_DIR);
  try {
    args[index] = relay.path;
    const child = spawn(process.execPath, args, { env: { ...process.env, ...relay.env }, stdio: "inherit", windowsHide: true });
    const terminate = () => child.kill("SIGTERM");
    process.once("SIGTERM", terminate);
    try {
      process.exitCode = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", code => resolve(code ?? 1));
      });
      const snapshot = await relay.finish();
      process.stdout.write(JSON.stringify({ type: "evaluator.model_usage", source: "model-relay", ...snapshot }) + "\n");
    } finally {
      process.removeListener("SIGTERM", terminate);
    }
  } finally {
    await relay.close();
  }
}
