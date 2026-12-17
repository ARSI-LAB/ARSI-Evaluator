import { readFile, writeFile, readdir, mkdir, rm } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { spawn, execFileSync } from "node:child_process";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { loadConfig } from "../../dist/application/config.js";
import { bootstrap } from "../../dist/application/plugins/bootstrap.js";
import { unitDirectory } from "../../dist/core/artifacts/artifacts.js";

const mode = process.argv[2] ?? "controlled";
if (!["controlled", "office", "office-cancel", "live", "fault", "resume", "cancel", "check", "prepare-fail"].includes(mode)) throw new Error("Use controlled, office, office-cancel, live, fault, resume, cancel, check, or prepare-fail");
process.env.EVALUATOR_TRANSFER_TOKEN = (await readFile("/security/token", "utf8")).trim();
process.env.EVALUATOR_SMOKE_MODEL_KEY = "smoke-only-not-a-model-key";
// Ray startup varies with image preparation and client initialization. Interrupt
// only after both controlled workers have received their attempts.
async function cancelAfterDispatch(child) {
  while (child.exitCode === null && child.signalCode === null) {
    await delay(250);
    const run = await snapshot({ optional: true });
    const running = run?.manifest.remoteAttempts?.filter(attempt => attempt.state === "running") ?? [];
    if (running.length === 2) {
      // The handshake precedes the solver writing its wait-once marker.
      await delay(2000);
      child.kill("SIGINT");
      return;
    }
  }
}
const execute = (args, cancel) => new Promise((resolve, reject) => {
  const child = spawn("node", ["dist/cli.js", ...args, ...(args[0] === "run" ? ["--patch", "/experiment/cordis.patch.yaml"] : [])], { stdio: "inherit", env: process.env });
  if (child.pid) writeFileSync("/results/active-cli.pid", String(child.pid));
  if (cancel) cancelAfterDispatch(child).catch(error => {
    child.kill("SIGINT");
    reject(error);
  });
  child.on("error", reject); child.on("exit", code => {
    rm("/results/active-cli.pid", { force: true }).then(() => resolve(code), reject);
  });
});
const experiment = "/experiment/experiment.yaml";
const state = "/results/last.json";
if (mode !== "check") {
  // Verify two distinct evaluator-capable Ray nodes before spending time on data/images.
  execFileSync("python", ["-c", "import ray; ray.init(address='ray://head:10001',log_to_driver=False); nodes=[n['NodeID'] for n in ray.nodes() if n['Alive'] and n['Resources'].get('evaluator_slot',0)>=1]; print(nodes); assert len(set(nodes))>=2; ray.shutdown()"], { stdio: "inherit" });
}
let config;
let before;
if (mode === "resume" || mode === "check") {
  config = JSON.parse(await readFile(state, "utf8"));
  await writeFile(experiment, JSON.stringify(config));
} else {
  const office = ["office", "office-cancel", "live"].includes(mode);
  if (mode === "live") for (const key of ["MODEL_NAME", "MODEL_ENDPOINT", "MODEL_API_KEY"]) assert.ok(process.env[key], `Missing ${key}`);
  config = {
    services: {
      default: mode === "live" ? { model: process.env.MODEL_NAME, base_url: process.env.MODEL_ENDPOINT, api: "openai-completions", api_key: "${MODEL_API_KEY}" }
        : { model: "fixture", base_url: "https://fixture.invalid/v1", api: "openai-completions", provider: "openai", api_key: "${EVALUATOR_SMOKE_MODEL_KEY}" },
    },
    benchmark: {
      ...(office ? { name: "workbuddy", scenario: "office", config: { cacheDir: "/results/cache/office" } } : { name: "ray-fixture", config: { failNodePreparation: mode === "prepare-fail" } }),
    },
    evaluation: {
      solver: mode === "live" ? { name: "simpleagent", service: "default" } : office ? { name: "office-smoke", service: "default", config: { waitOnce: mode === "office-cancel" } } : { name: "ray-fixture", service: "default", config: { waitOnce: mode === "fault" || mode === "cancel" } },
    },
    environment: { name: office ? "docker" : "local" },
    scheduler: { name: "ray", config: { endpoint: "ray://head:10001", pythonExecutable: "/usr/local/bin/python", concurrency: 2, heartbeatTimeoutMs: 30000, cancelGraceMs: 150000, startupTimeoutMs: 120000,
      collector: { host: "0.0.0.0", port: 9443, publicUrl: "https://coordinator:9443", certFile: "/security/cert.pem", keyFile: "/security/key.pem" } } },
    metrics: [{ name: "harbor-score" }, { name: "duration" }],
    run: { maxUnits: 2, timeoutSeconds: office ? 4500 : 120, ...(mode === "prepare-fail" ? { onError: "abort" } : {}) },
    output: { directory: `/results/${mode}-${Date.now()}` },
  };
  if (office) {
    await writeFile(experiment, JSON.stringify(config));
    const loaded = await loadConfig(experiment, {}, process.env, { patchPath: "/experiment/cordis.patch.yaml" });
    const components = await bootstrap(loaded, "/experiment", "/experiment/cordis.patch.yaml");
    try {
      const signal = new AbortController().signal;
      const source = await components.benchmark.resolveSource(null, signal);
      const unitIds = [];
      for await (const ref of components.benchmark.enumerate(source, signal)) { unitIds.push(ref.id); if (unitIds.length === 2) break; }
      assert.equal(unitIds.length, 2);
      config.run = { unitIds, timeoutSeconds: config.run.timeoutSeconds };
    } finally { await components.dispose(); }
  }
  await writeFile(experiment, JSON.stringify(config));
  await writeFile(state, JSON.stringify(config));
}
async function snapshot({ optional = false } = {}) {
  const root = config.output.directory;
  const entries = await readdir(root, { withFileTypes: true }).catch(error => {
    if (optional && error.code === "ENOENT") return [];
    throw error;
  });
  const runs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const directory = join(root, entry.name);
    try {
      runs.push({ directory, manifest: JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")) });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  if (optional && !runs.length) return;
  assert.equal(runs.length, 1);
  return runs[0];
}
if (mode === "resume") before = await snapshot();
if (mode !== "check") {
  if (mode === "fault") console.log("Stop one worker in another terminal after its attempt becomes running; restart it before resume.");
  const code = await execute(["run", experiment, ...(mode === "resume" ? ["--resume", before.manifest.runId] : [])], mode === "cancel");
  if (!["fault", "cancel", "office-cancel", "prepare-fail"].includes(mode)) assert.equal(code, 0, "CLI run failed");
}
const run = await snapshot();
const attempts = run.manifest.remoteAttempts ?? [];
if (mode === "prepare-fail") {
  assert.equal(run.manifest.status, "error");
  assert.equal(attempts.length, 0, "Preparation failure must not dispatch attempts");
  assert.equal(run.manifest.preparationRounds?.at(-1)?.status, "error");
  // An aborted preparation round persists local failure evidence without dispatching workers.
  for (const unitId of run.manifest.units.map(unit => unit.id)) {
    const directory = join(run.directory, unitDirectory(run.manifest, unitId), "attempts");
    const ids = await readdir(directory);
    assert.equal(ids.length, 1, "Expected one preparation failure record per task");
    const record = JSON.parse(await readFile(join(directory, ids[0], "result.json"), "utf8"));
    assert.equal(record.schemaVersion, 4);
    assert.equal(record.key.unitId, unitId);
    assert.equal(record.executionStatus, "failed");
    assert.deepEqual(record.assessment, { status: "unavailable", reason: "ENV_PREPARATION_FAILED" });
    assert.ok(record.errors.some(error => error.phase === "prepare" && error.code === "ENV_PREPARATION_FAILED"));
  }
  console.log("Preparation failure barrier passed:", run.directory);
} else if (["fault", "cancel", "office-cancel"].includes(mode)) {
  assert.notEqual(run.manifest.status, "completed");
  assert.ok(attempts.some(a => a.nodeId), "No worker started; infrastructure setup failed before the fault test");
  if (mode === "fault") assert.ok(attempts.some(a => a.state === "uncollected"), "Expected uncollected worker evidence");
  if (mode === "cancel" || mode === "office-cancel") {
    let cancelled = 0;
    for (const attempt of attempts.filter(a => a.state === "collected")) {
      const record = JSON.parse(await readFile(join(run.directory, unitDirectory(run.manifest, attempt.key.unitId), "attempts", attempt.key.attemptId, "result.json"), "utf8"));
      if (record.executionStatus === "cancelled") cancelled++;
    }
    assert.ok(cancelled > 0, "Expected a collected cancelled attempt; reset markers and retry");
  }
  console.log("Partial run retained:", run.directory);
} else {
  assert.equal(run.manifest.status, "completed");
  const collected = attempts.filter(a => a.state === "collected");
  const unitIds = new Set(collected.map(a => a.key.unitId));
  assert.equal(unitIds.size, run.manifest.units.map(unit => unit.id).length);
  assert.ok(collected.every(a => a.receipt));
  // A lost worker participated even if its replacement ran on the surviving node.
  const nodes = [...new Set(attempts.filter(a => a.state === "collected" || a.state === "uncollected")
    .map(a => a.nodeId).filter(Boolean))];
  assert.ok(nodes.length >= 2, "Expected attempts on two different Ray nodes");
  if (["controlled", "office", "live"].includes(mode)) assert.equal(attempts.length, run.manifest.units.map(unit => unit.id).length, "Unexpected duplicate attempts");
  const records = [];
  for (const unitId of run.manifest.units.map(unit => unit.id)) {
    const candidates = collected.filter(a => a.key.unitId === unitId);
    const completed = [];
    for (const attempt of candidates) {
      const directory = join(run.directory, unitDirectory(run.manifest, unitId), "attempts", attempt.key.attemptId);
      const record = JSON.parse(await readFile(join(directory, "result.json"), "utf8"));
      if (record.executionStatus === "completed") {
        assert.ok(record.schemaVersion === 4 && record.assessment.status === "valid" && Number.isFinite(record.assessment.score));
        if (config.benchmark.name === "workbuddy") {
          const score = JSON.parse(await readFile(join(directory, "verifier/score.json"), "utf8"));
          assert.equal(score.reward, record.assessment.score);
          assert.equal(score.scoring.implementation, "evaluator-workbuddy-office-rule");
        }
        completed.push(record);
      }
    }
    assert.equal(completed.length, 1, "Task must have one completed attempt");
    records.push(completed[0]);
  }
  if (run.manifest.preparationKind === "planned") {
    const rounds = run.manifest.preparationRounds ?? [];
    assert.ok(rounds.some(round => round.status === "ready"), "Missing successful batch preparation");
    for (const record of records) {
      // A resumed task may have a new placement. Check the last round before this attempt.
      const ready = rounds.findLast(round => round.status === "ready" && round.unitIds.includes(record.key.unitId) && Date.parse(round.finishedAt) <= Date.parse(record.startedAt));
      assert.ok(ready, "Task started before its preparation barrier");
      assert.ok(ready.placements?.some(item => item.unitId === record.key.unitId && collected.some(attempt => attempt.key.attemptId === record.key.attemptId && attempt.nodeId === item.nodeId)), "Task ran outside its prepared placement");
    }
  }
  const events = records.flatMap(r => [{ at: Date.parse(r.startedAt), delta: 1 }, { at: Date.parse(r.finishedAt), delta: -1 }]).sort((a, b) => a.at - b.at || a.delta - b.delta);
  let active = 0;
  for (const event of events) { active += event.delta; assert.ok(active <= 2, "Concurrency exceeded two"); }
  if (before) for (const old of before.manifest.remoteAttempts ?? []) if (old.state === "collected") {
    // Collected cancellation results may legitimately be replaced on resume.
    const recordPath = join(before.directory, unitDirectory(before.manifest, old.key.unitId), "attempts", old.key.attemptId, "result.json");
    const record = JSON.parse(await readFile(recordPath, "utf8"));
    if (record.executionStatus === "completed")
      assert.ok(records.some(r => r.key.unitId === old.key.unitId && r.key.attemptId === old.key.attemptId), "Completed task reran");
  }
  assert.equal(await execute(["report", run.directory]), 0);
  await mkdir("/results/acceptance", { recursive: true });
  await writeFile(`/results/acceptance/${mode}.json`, JSON.stringify({ directory: run.directory, nodes, collectedNodes: [...new Set(collected.map(a => a.nodeId))], units: unitIds.size }, null, 2));
  console.log("Acceptance passed:", run.directory);
}
