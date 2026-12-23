import { readFile, readdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join } from "node:path";
import assert from "node:assert/strict";
import { JobsClient } from "../../dist/infrastructure/ray/jobs-client.js";

export async function reattachJob(config, file, output) {
  const spawnCli = args => {
    const child = spawn("node", ["dist/cli.js", ...args, ...(args[0] === "run" ? ["--patch", "/experiment/cordis.patch.yaml"] : [])], { stdio: "inherit", env: process.env });
    child.on("error", error => { throw error; });
    return child;
  };
  const exitCode = child => new Promise(done => child.on("exit", done));

  // Submit and observe; the job outlives a hard CLI kill (not a SIGINT cancel).
  const client = await JobsClient.create(config.deployment, path => path);
  const first = spawnCli(["run", file]);
  const firstExit = exitCode(first);
  let receipt;
  try {
    for (let i = 0; i < 120 && first.exitCode === null && first.signalCode === null; i++) {
      await new Promise(done => setTimeout(done, 500));
      // The local receipt precedes remote admission and shares .jobs with the retry YAML.
      const names = await readdir(join(output, ".jobs")).catch(error => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      const name = names.find(item => item.endsWith(".json"));
      if (!name) continue;
      const candidate = JSON.parse(await readFile(join(output, ".jobs", name), "utf8"));
      const job = await client.call(`/jobs/${candidate.jobId}`).catch(error => {
        if (error.statusCode === 404 || error.statusCode === 409) return;
        throw error;
      });
      if (job?.status === "RUNNING") { receipt = candidate; break; }
    }
    assert.ok(receipt, "Expected a running cluster job before interrupting its client");
  } finally {
    first.kill("SIGKILL");
    await firstExit;
  }
  assert.equal(first.signalCode, "SIGKILL");
  console.log("First CLI killed; job continues on the cluster:", receipt.jobId);

  // Resume without a run-id: no local copy yet, so the only live job is reattached.
  assert.equal(await exitCode(spawnCli(["run", file, "--resume"])), 0);
  return receipt;
}
