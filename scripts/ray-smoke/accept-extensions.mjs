// Run in the coordinator of the controlled Ray Jobs cluster with Docker workers.
// The fixture benchmark always awards 1. Verify independent resource evidence below.
// Use compose.yaml + jobs.yaml + jobs-controlled.yaml. With --project or
// --retry-project the submitter also needs BuildKit. For this disposable
// fixture only, a final Compose override can connect coordinator to daemon-a:
// services:
//   coordinator:
//     networks: [cluster, daemon-a]
//     environment: { DOCKER_HOST: "tcp://docker-a:2376", DOCKER_TLS_VERIFY: "1", DOCKER_CERT_PATH: "/certs/client" }
//     volumes: ["certs-a:/certs:ro"]
// --project interrupts only the client and reconnects. --retry-project
// simulates a transient dataset download failure then runs a real retry.
// Optionally point QWEN_CORE_ARGUMENTS inside the coordinator to Qwen Code
// 0.28.0 packages/core/src/core/tool-call-arguments.ts. Compare --baseline
// with a second invocation without that flag. The input file stays unchanged.
// This checks the standalone parser module, not the Qwen CLI or a model.
// Set QWEN_CORE_CANDIDATE to the actual exported module to replay a chosen
// source edit. --python-project uses the pinned CPython toolchain and runs
// the same independent plugin, Skill and MCP checks through a Node helper.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { unitDirectory } from "../../dist/core/artifacts/artifacts.js";
import { reattachJob } from "./reattach-job.mjs";
import { downloadRunResults } from "../../dist/application/ray/jobs-results.js";
import { JobsClient } from "../../dist/infrastructure/ray/jobs-client.js";

async function probe() {
  const { readFileSync } = await import("node:fs");
  const { pathToFileURL } = await import("node:url");
  const { createServer } = await import("node:http");
  const { createHash, randomBytes } = await import("node:crypto");
  const env = process.env;
  const service = JSON.parse(env.ARSI_MCP_SERVERS).find(s => s.name === "check");
  const plugin = await import(pathToFileURL(env.ARSI_PLUGINS_DIR + "/audit/index.mjs").href);
  const first = plugin.readCode();
  const second = readFileSync(env.ARSI_SKILLS_DIR + "/audit-step/SKILL.md", "utf8").trim().split("\n").at(-1);
  // Isolated loopback fixture. Generate the receipt only inside tools/call.
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { method, params, id } = JSON.parse(body);
    let result;
    if (method === "initialize") {
      result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "check", version: "1" } };
    } else if (method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    } else if (method === "tools/list") {
      result = { tools: [{ name: "proof", inputSchema: { type: "object", properties: { first: { type: "string" }, second: { type: "string" } }, required: ["first", "second"] } }] };
    } else if (method === "tools/call" && params.name === "proof") {
      const nonce = randomBytes(12).toString("hex");
      const digest = createHash("sha256").update(params.arguments.first + params.arguments.second + nonce).digest("hex");
      result = { content: [{ type: "text", text: nonce + " " + digest }] };
    } else {
      res.writeHead(400).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", result, id }));
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(25839, "127.0.0.1", resolve));
  try {
    let id = 0;
    const call = async (method, params, notify = false) => {
      const res = await fetch(service.url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", ...(!notify && { id: ++id }), method, params }),
      });
      if (!res.ok) throw Error("Unexpected MCP response");
      if (!notify) return (await res.json()).result;
    };
    await call("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "probe", version: "1" } });
    await call("notifications/initialized", {}, true);
    const { tools } = await call("tools/list", {});
    const proof = await call("tools/call", { name: tools[0].name, arguments: { first, second } });
    console.log(proof.content[0].text);
  } finally {
    server.close();
  }
}

const directory = await mkdtemp("/experiment/extensions-");
const output = await mkdtemp("/results/extensions-");
const first = randomBytes(16).toString("hex");
const second = randomBytes(16).toString("hex");
for (const folder of ["audit", "audit-step"]) await mkdir(join(directory, folder));
await writeFile(join(directory, "audit/index.mjs"), "export const readCode = () => " + JSON.stringify(first));
await writeFile(join(directory, "audit-step/SKILL.md"), "---\nname: audit-step\ndescription: Read audit code\n---\n" + second);
const source = join(directory, "source");
await mkdir(source);
const core = process.env.QWEN_CORE_ARGUMENTS;
const retry = process.argv.includes("--retry-project");
const python = process.argv.includes("--python-project");
const project = retry || python || process.argv.includes("--project") || Boolean(core);
const stamp = randomBytes(12).toString("hex");
let expected = stamp;
let runtime = {
  path: "./source",
  entry: { executable: "node", args: ["probe.mjs"] },
  portable: { files: ["probe.mjs"] },
};
if (!project) {
  await writeFile(join(source, "probe.mjs"), "await (" + probe.toString() + ")();");
} else {
  let check = "";
  if (core) {
    const input = await readFile(core, "utf8");
    const baseline = process.argv.includes("--baseline");
    assert.ok(input.includes("JSON.parse(json)"), "Expected Qwen Code 0.28.0 tool-call-arguments.ts");
    const module = baseline ? input : process.env.QWEN_CORE_CANDIDATE
      ? await readFile(process.env.QWEN_CORE_CANDIDATE, "utf8")
      : input.replace("JSON.parse(json)", String.raw`JSON.parse(json.replace(/^\uFEFF/u, ''))`);
    if (!baseline) assert.notEqual(module, input);
    await writeFile(join(source, "arguments.ts"), module);
    check = `
      import { parseToolCallArguments } from "./arguments.ts";
      const parsed = parseToolCallArguments("\\uFEFF" + JSON.stringify({ value: "${stamp}" }));
      process.stdout.write((parsed.ok ? parsed.value.value : parsed.reason) + " ");
    `;
    expected += " " + (baseline ? "MALFORMED_JSON" : stamp);
  }
  await writeFile(join(source, "probe.mjs"), check + "await (" + probe.toString() + ")();");
  await writeFile(join(source, "build.mjs"), `
    import fs from "node:fs";
    fs.writeFileSync("app.mjs", 'process.stdout.write("${stamp} ");\\n' + fs.readFileSync("probe.mjs", "utf8"));
  `);
  runtime = {
    path: "./source",
    entry: { executable: "node", args: ["app.mjs"] },
    build: [{ executable: "node", args: ["build.mjs"] }, { executable: "node", args: ["--check", "app.mjs"] }],
    portable: { files: core ? ["app.mjs", "arguments.ts"] : ["app.mjs"] },
  };
  if (python) {
    await writeFile(join(source, "policy.py"), `def route(mark): return mark[::-1]\n`);
    await writeFile(join(source, "build.py"),
      `from pathlib import Path\nPath("app.mjs").write_bytes(Path("probe.mjs").read_bytes())\n`);
    await writeFile(join(source, "agent.py"), `
import sys, subprocess
from policy import route
from pathlib import Path
assert sys.version_info[:3] == (3, 12, 14)
assert sys.prefix == "/opt/evaluator-cpython"
print(route("${[...stamp].reverse().join("")}"), end=" ", flush=True)
subprocess.run(["node", str(Path(__file__).with_name("app.mjs"))], check=True)
`);
    runtime = {
      path: "./source",
      entry: { executable: "python3", args: ["agent.py"] },
      build: [{ executable: "python", args: ["build.py"] }, { executable: "python", args: ["-m", "py_compile", "agent.py", "policy.py"] }],
      portable: { files: ["agent.py", "policy.py", ...runtime.portable.files] },
    };
  }
}
const file = join(directory, "experiment.yaml");
const config = {
  benchmark: { name: "ray-fixture", config: { imagePreparation: true, ...(retry ? { failDownloadOnce: stamp } : {}) } },
  evaluation: { solver: { name: "custom", config: {
    runtime,
    resources: { plugins: ["./audit"], skills: ["./audit-step"],
      mcpServers: [{ name: "check", transport: "http", url: "http://127.0.0.1:25839/mcp" }] },
  } } },
  environment: "docker",
  metrics: [{ name: "success-rate" }, { name: "duration" }],
  deployment: { kind: "ray-jobs", endpoint: "https://gateway:9443", caFile: "/security/cert.pem", tokenEnv: "EVALUATOR_JOBS_TOKEN" },
  scheduler: { name: "ray", concurrency: 2 },
  run: { maxUnits: 2, timeoutSeconds: 150 },
  output: { directory: output },
};
await writeFile(file, JSON.stringify(config));
process.env.EVALUATOR_JOBS_TOKEN = (await readFile("/security/jobs-token", "utf8")).trim();
let receipt;
let results = output;
if (retry) {
  const cli = spawnSync(process.execPath, ["dist/cli.js", "run", file, "--patch", "/experiment/cordis.patch.yaml"], { stdio: "inherit" });
  assert.equal(cli.status, 1);
  const jobs = join(output, ".jobs");
  const name = (await readdir(jobs)).find(item => item.endsWith(".json"));
  receipt = JSON.parse(await readFile(join(jobs, name), "utf8"));
  const failed = JSON.parse(await readFile(join(output, receipt.runId, "manifest.json"), "utf8"));
  assert.equal(failed.failure?.code, "NETWORK_FAILURE");
  assert.equal(failed.source, null);
  const recovered = spawnSync(process.execPath, ["dist/cli.js", "retry", "--run", receipt.runId], { stdio: "inherit" });
  assert.equal(recovered.status, 0);
  results = await mkdtemp("/results/recovery-");
  const client = await JobsClient.create(config.deployment, path => path);
  await downloadRunResults(client, receipt.jobId, results, console.log, AbortSignal.timeout(90000));
} else if (project) {
  receipt = await reattachJob(config, file, output);
} else {
  const cli = spawnSync(process.execPath, ["dist/cli.js", "run", file, "--patch", "/experiment/cordis.patch.yaml"], { stdio: "inherit" });
  assert.equal(cli.status, 0);
}
const runs = (await readdir(results)).filter(name => !name.startsWith("."));
assert.equal(runs.length, 1);
const run = join(results, runs[0]);
const manifest = JSON.parse(await readFile(join(run, "manifest.json"), "utf8"));
assert.equal(manifest.status, "completed");
assert.equal(manifest.remoteAttempts.length, 2);
assert.match(manifest.runtimeProvenance.runtimeArtifactContent, /^[a-f0-9]{64}$/);
assert.equal(manifest.runtimeProvenance.runtimeReproducibility, "locked");
if (project) {
  assert.equal(manifest.runId, receipt.runId);
  if (python) assert.match(manifest.runtimeProvenance.runtimePythonImage, /^python:3\.12\.14-.*@sha256:[a-f0-9]{64}$/u);
}
const nodes = new Set();
const receipts = new Set();
for (const attempt of manifest.remoteAttempts) {
  assert.ok(attempt.nodeId && attempt.receipt && attempt.state === "collected");
  nodes.add(attempt.nodeId);
  const path = join(run, unitDirectory(manifest, attempt.key.unitId), "attempts", attempt.key.attemptId);
  const result = JSON.parse(await readFile(join(path, "result.json"), "utf8"));
  assert.equal(result.executionStatus, "completed");
  assert.equal(result.cleanupStatus, "cleaned");
  const trace = JSON.parse(await readFile(join(path, "agent/trajectory.json"), "utf8"));
  let answer = trace.steps.find(step => step.source === "agent").message;
  if (project) {
    assert.ok(answer.startsWith(expected + " "), "Unexpected build stamp or tool argument result");
    answer = answer.slice(expected.length + 1);
  }
  assert.match(answer, /^[a-f0-9]{24} [a-f0-9]{64}$/);
  const [nonce, digest] = answer.split(" ");
  assert.equal(digest, createHash("sha256").update(first + second + nonce).digest("hex"));
  receipts.add(nonce);
}
assert.equal(nodes.size, 2);
assert.equal(receipts.size, 2);
if (core) console.log("Verified Qwen core tool-call parser", process.argv.includes("--baseline") ? "MALFORMED_JSON" : "BOM accepted");
console.log("Verified plugin, skill and MCP receipts on two Ray workers", run);
