import { readFile, writeFile, readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import assert from "node:assert/strict";
import { reattachJob } from "./reattach-job.mjs";
import { unitDirectory } from "../../dist/core/artifacts/artifacts.js";

process.env.EVALUATOR_JOBS_TOKEN = (await readFile("/security/jobs-token", "utf8")).trim();
process.env.EVALUATOR_SMOKE_MODEL_KEY = "smoke-only-not-a-model-key";
const file = "/experiment/jobs-controlled.json";
const output = `/results/jobs-controlled-${Date.now()}`;
const config = {
  services: { default: { model: "fixture", base_url: "https://fixture.invalid/v1", api: "openai-completions", api_key: "${EVALUATOR_SMOKE_MODEL_KEY}" } },
  benchmark: { name: "ray-fixture" }, evaluation: { solver: { name: "ray-fixture", service: "default" } }, environment: "local",
  deployment: { kind: "ray-jobs", endpoint: "https://gateway:9443", caFile: "/security/cert.pem", tokenEnv: "EVALUATOR_JOBS_TOKEN" },
  scheduler: { name: "ray", concurrency: 2 },
  metrics: [{ name: "success-rate" }, { name: "duration" }], run: { maxUnits: 2, timeoutSeconds: 120 }, output: { directory: output },
};
await writeFile(file, JSON.stringify(config));
const receipt = await reattachJob(config, file, output);

const runs = (await readdir(output)).filter(name => !name.startsWith(".")); assert.equal(runs.length, 1);
const directory = join(output, runs[0]); const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
assert.equal(manifest.runId, receipt.runId);
assert.equal(manifest.status, "completed"); assert.equal(manifest.units.map(unit => unit.id).length, 2);
const attempts = manifest.remoteAttempts ?? [];
assert.equal(attempts.length, 2); assert.ok(attempts.every(a => a.state === "collected" && a.receipt));
assert.ok(new Set(attempts.map(a => a.nodeId)).size >= 2);
for (const a of attempts) {
  const result = JSON.parse(await readFile(join(directory, unitDirectory(manifest, a.key.unitId), "attempts", a.key.attemptId, "result.json"), "utf8"));
  assert.equal(result.executionStatus, "completed"); assert.equal(result.assessment.score, 1);
}
// The follow CLI already rebuilt the report; `report` must reproduce it offline.
assert.equal(spawnSync("node", ["dist/cli.js", "report", directory], { stdio: "inherit" }).status, 0);
console.log("Ray Jobs acceptance passed:", directory);
