import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { expect, test } from "vitest";
import { EvaluatorError } from "../../src/core/errors/evaluator-error.js";
import { patchSource } from "../../src/domains/harness/benchmarks/patch-source.js";
import { patchReplay } from "../../src/domains/harness/benchmarks/patch-replay.js";
import { LocalRunStore } from "../../src/plugins/stores/local.js";
import { PatchScoreMetrics } from "../../src/domains/harness/metrics/patch-score.js";
import { runTask } from "../../src/core/execution/run-task.js";
import { onDemand } from "../../src/core/preparation/task-preparation.js";
import { unitDigest } from "../../src/core/artifacts/artifacts.js";
import { HarborBenchmark, parseHarborConfig } from "../../src/domains/harness/benchmarks/protocols/harbor/index.js";
import { DockerEnvironment } from "../../src/plugins/environments/docker/environment.js";
import { readProcess } from "../../src/infrastructure/process/output.js";
import { writeFixture } from "../fixtures/dataset-tasks.js";
import { harness } from "../fixtures/engine/fakes.js";
import { storeRun } from "../fixtures/results/store-fixture.js";
import { testUnits } from "../fixtures/results/units.js";

const image = process.env.EVALUATOR_PATCH_TEST_IMAGE;
const publicTask = process.env.EVALUATOR_SWE_PRO_TASK;

test.each(["initial", "fresh", "apply", "empty", "timeout", "binary"] as const)("patch grading handles %s evidence", async mode => {
  const root = await mkdtemp(join(tmpdir(), "patch-evidence-"));
  const value = harness(root, { transfer: true });
  const { components, config } = value;
  const signal = AbortSignal.timeout(15_000);
  const ref = { id: "sample", recordKey: "sample" };
  const prepare = components.benchmark.prepare.bind(components.benchmark);
  const open = components.environment.prepare.bind(components.environment);
  const commands: string[] = [];
  const beforeSolve = "a".repeat(40);
  const atCapture = mode === "empty" ? "b".repeat(40) : beforeSolve;
  try {
    if (mode === "timeout") components.solver.solve = async () => { throw new EvaluatorError("SOLVER_AGENT_TIMEOUT", "solve deadline"); };
    components.benchmark.prepare = async (...args) => ({
      ...await prepare(...args), transfer: null, patchGrading: true, verificationMode: "separate",
    });
    components.environment.prepare = async (...args) => {
      const session = await open(...args);
      session.enterPrivateAccess = async () => { value.events.push("private"); };
      session.upload = async () => { value.events.push("upload"); };
      session.start = async command => {
        const capture = session.id === "solve-id";
        const before = command.args[1] === "git rev-parse --verify HEAD";
        if (capture) value.events.push(before ? "head" : "capture");
        else commands.push(command.args.join(" "));
        const output = before ? beforeSolve + "\n" : atCapture + "\n" + Buffer.from(mode === "empty" ? "" :
          mode === "binary" ? "diff --git a/logo b/logo\nBinary files a/logo and b/logo differ\n" : "fixture diff").toString("base64");
        return {
          stdout: (async function* () { if (capture) yield Buffer.from(output); })(),
          stderr: (async function* () {})(),
          done: Promise.resolve({ code: !capture && mode === "apply" ? 1 : 0, signal: null }),
          async stop() {},
        };
      };
      return session;
    };
    components.benchmark.verify = async () => {
      value.events.push("initial");
      if (mode === "initial") throw new Error("diagnostic failed");
      return { score: 1, passed: true, details: {} };
    };
    components.benchmark.verifyPatch = async () => {
      value.events.push("fresh");
      if (mode === "fresh") throw new Error("clean verifier failed");
      return { score: 0, passed: false, details: {} };
    };
    const source = await components.benchmark.resolveSource(null, signal);
    await components.store.create(config.experiment.output.directory, { ...storeRun, source, units: testUnits([ref.id]) }, {});
    const result = await runTask(onDemand({ runId: storeRun.runId, unitId: ref.id, attemptId: "first", ref,
      configFingerprint: storeRun.configFingerprint }), components, source, signal, { workspaceRoot: join(root, "workspaces") });
    expect(value.events.filter(e => ["head", "private", "capture", "initial", "solve.cleanup", "fresh", "verify.cleanup"].includes(e)),
      JSON.stringify(result.errors)).toEqual(["head", "private", "capture", "initial", "solve.cleanup", "fresh", "verify.cleanup"]);
    expect(result.assessment).toMatchObject(mode === "fresh" ? { status: "unavailable" } : { status: "valid", score: 0 });
    expect(result.result?.payload).toMatchObject({ verdict: { details: { replay: {
      initial: mode === "initial" ? null : 1, heads: { beforeSolve, atCapture },
    } } } });
    const snapshot = await components.store.snapshot();
    const metrics = await new PatchScoreMetrics().compute(snapshot);
    expect(metrics.value).toMatchObject({ ungraded: mode === "fresh" ? 1 : 0, replayScore: 0,
      changedHeads: mode === "empty" ? 1 : 0, emptyAfterHeadChange: mode === "empty" ? 1 : 0 });
    if (mode === "timeout") expect(result.result?.payload).toMatchObject({ solve: { observations: { incomplete: true } } });
    expect((result.warnings ?? []).some(w => w.code === "PATCH_BINARY_DIFF")).toBe(mode === "binary");
    if (mode === "apply") {
      expect(commands).toEqual([expect.stringContaining("--verbose"), expect.stringContaining("--3way"), expect.stringContaining("--fuzz=3")]);
      expect(result.result?.payload).toMatchObject({ verdict: { details: { replay: { applyCode: 1, application: [
        { method: "git", code: 1 }, { method: "three-way", code: 1 }, { method: "patch", code: 1 },
      ] } } } });
    }
    if (mode === "empty") {
      expect(commands).toEqual([]);
      expect(value.events).not.toContain("upload");
      expect(result.warnings).toContainEqual(expect.objectContaining({ code: "PATCH_HEAD_CHANGED", message: expect.stringContaining("empty") }));
      const sections = await new PatchScoreMetrics().reporting.sections({ snapshot, metrics: {}, evidenceRoot: root });
      expect(JSON.stringify(sections)).toContain("空补丁，已提交修改未进入复测");
    }
    if (mode === "fresh") {
      await components.store.saveReportBundle({ snapshotDigest: snapshot.digest, files: [], markdown: "fixture", documents: [], mode: "update" });
      const runRoot = join(config.experiment.output.directory, storeRun.runId);
      const history = patchSource({ ...components.benchmark, resolveSource: async () => structuredClone(source) }, runRoot);
      const lock = await history.resolveSource(null, signal);
      expect((await history.prepare(ref, lock, signal)).replay).toMatchObject({ heads: { beforeSolve, atCapture }, initial: 1 });
      expect((await history.resolveSource(lock, signal)).metadata).toEqual(lock.metadata);
      const index = JSON.parse(await readFile(join(runRoot, "results.jsonl"), "utf8"));
      expect(index.evidenceSha256).toMatch(/^[a-f0-9]{64}$/u);
      const path = join(runRoot, dirname(index.path), "files.json");
      const files = JSON.parse(await readFile(path, "utf8"));
      await writeFile(path, JSON.stringify({ ...files, files: files.files.reverse() }));
      await expect(history.resolveSource(lock, signal)).rejects.toMatchObject({ code: "SOURCE_CHANGED" });
      const reopened = await history.resolveSource(null, signal);
      await expect(history.prepare(ref, reopened, signal)).rejects.toThrow(/Published source evidence mismatch/);
    }
  } finally {
    await value.dispose();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test.skipIf(!image).each(["complete", "partial"])("patch grading isolates the diagnostic filesystem with %s application", async mode => {
  const root = await mkdtemp(join(tmpdir(), "patch-grade-"));
  const value = harness(root);
  const signal = AbortSignal.timeout(240_000);
  try {
    const dataset = join(root, "data");
    await writeFixture(dataset, {
      "tasks/example/task.toml": `[environment]
docker_image = "${image}"
workdir = "/app"
[agent]
network_mode = "no-network"
timeout_sec = 3000
[verifier]
network_mode = "public"
timeout_sec = 3000
`,
      "tasks/example/instruction.md": "Create a file",
      "tasks/example/tests/test.sh": `set -e
test -f answer.txt
if test -f /tmp/solve-only; then echo 1; else echo 0; fi > /logs/verifier/reward.txt
`,
    });
    const benchmark = new HarborBenchmark(parseHarborConfig({ grading: "git-patch-replay",
      tasks: { id: "directory" }, source: { kind: "local", path: dataset } }));
    value.components.benchmark = benchmark;
    value.components.environment = new DockerEnvironment({ modelEndpoint: "https://example.invalid/v1" });
    value.components.solver.requirements = () => [];
    const source = await benchmark.resolveSource(null, signal);
    const ref = { id: "example", recordKey: "tasks/example" };
    const solve = value.components.solver.solve.bind(value.components.solver);
    value.components.solver.solve = async (input, session, context) => {
      expect(session.executionNetwork).toBe("model-api");
      const result = await readProcess(await session.start({ executable: "bash", args: ["-c", [
        "set -e",
        "test ! -f /tests/test.sh",
        "test ! -f /solution/gold_patch.diff",
        "if timeout 8 git ls-remote https://github.com/scaleapi/SWE-bench_Pro-os.git HEAD; then exit 41; fi",
        "echo committed > committed-only.txt",
        "git add committed-only.txt",
        "git -c user.email=fixture@example.invalid -c user.name=fixture commit -qm fixture",
        // Clean replay lacks the committed file. The last fallback can still apply answer.txt.
        ...(mode === "partial" ? ["echo changed >> committed-only.txt"] : []),
        "echo staged > staged.txt && git add staged.txt",
        "echo answer > answer.txt && touch /tmp/solve-only",
      ].join("\n")], cwd: session.workdir, env: {}, input: null }, signal), signal);
      expect(result.code).toBe(0);
      return solve(input, session, context);
    };
    await value.components.store.create(value.config.experiment.output.directory, { ...storeRun, source, units: testUnits([ref.id]) }, {});
    const record = await runTask(onDemand({ runId: storeRun.runId, unitId: ref.id, attemptId: "first", ref,
      configFingerprint: storeRun.configFingerprint }), value.components, source, signal, { workspaceRoot: join(root, "workspaces") });
    expect(record, JSON.stringify(record.errors)).toMatchObject({ executionStatus: "completed", cleanupStatus: "cleaned",
      assessment: { status: "valid", score: 0 }, result: { payload: { verdict: { details: { replay: {
        initial: 1, applyCode: mode === "partial" ? 1 : 0,
      } } } } } });
    const attempt = join(value.config.experiment.output.directory, storeRun.runId, "tasks", unitDigest(ref.id), "attempts/first");
    const diff = await readFile(join(attempt, "artifacts/model.patch"), "utf8");
    expect(diff).toContain("answer.txt");
    expect(diff).toContain("staged.txt");
    if (mode === "partial") {
      expect(diff).toContain("committed-only.txt");
      const replay = JSON.parse(await readFile(join(attempt, "verifier/replay.json"), "utf8"));
      expect(replay.application.map((entry: { method: string }) => entry.method)).toEqual(["git", "three-way", "patch"]);
      expect(replay.application.every((entry: { code: number }) => entry.code !== 0)).toBe(true);
    } else expect(diff).not.toContain("committed-only.txt");
    expect(await readFile(join(attempt, "initial/reward.txt"), "utf8")).toBe("1\n");
    expect(await readFile(join(attempt, "verifier/reward.txt"), "utf8")).toBe("0\n");
    expect(JSON.parse(await readFile(join(attempt, "files.json"), "utf8")).files)
      .toContainEqual(expect.objectContaining({ kind: "model-patch", format: "diff" }));

    const store = value.components.store;
    const snapshot = await store.snapshot();
    const metrics = await new PatchScoreMetrics().compute(snapshot);
    expect(metrics.value).toMatchObject({ initialScore: 1, replayScore: 0, differences: 1,
      changedHeads: 1, emptyAfterHeadChange: 0, applyFailures: mode === "partial" ? 1 : 0 });
    expect(record.warnings).toContainEqual(expect.objectContaining({ code: "PATCH_HEAD_CHANGED" }));
    await store.saveReportBundle({ snapshotDigest: snapshot.digest, files: metrics.files.map(file => ({ ...file, provider: "patch-score" })),
      markdown: "fixture", documents: [], mode: "update" });
    const output = value.config.experiment.output.directory;
    const history = patchSource(benchmark, join(output, storeRun.runId));
    const lock = await history.resolveSource(null, signal);
    const protocol = { ...storeRun.protocol, name: "patch-replay", version: "1", resultSchema: patchReplay.codec.schema };
    const replayStore = new LocalRunStore();
    try {
      await replayStore.create(output, { ...storeRun, runId: "second", protocol, source: lock, units: testUnits([ref.id]) }, {});
      const replay = await runTask(onDemand({ runId: "second", unitId: ref.id, attemptId: "second", ref,
        configFingerprint: storeRun.configFingerprint }), { ...value.components, domain: new Map(),
        benchmark: history, protocol: patchReplay, protocolIdentity: protocol, store: replayStore }, lock, signal,
      { workspaceRoot: join(root, "workspaces") });
      expect(replay, JSON.stringify(replay.errors)).toMatchObject({ executionStatus: "completed",
        cleanupStatus: "cleaned", assessment: { status: "valid", score: 0 },
        result: { payload: { sourceRun: storeRun.runId, sourceAttempt: "first", verdict: { details: { replay: { initial: 1 } } } } } });
      expect(value.inputs).toHaveLength(1);
      expect(replay.warnings).toContainEqual(expect.objectContaining({ code: "PATCH_HEAD_CHANGED" }));
      expect((await store.snapshot()).digest).toBe(snapshot.digest);
    } finally {
      await replayStore.close();
    }
  } finally {
    await value.dispose();
    await rm(root, { recursive: true, force: true });
  }
}, 260_000);

test.skipIf(!publicTask)("Public V2 gold patch passes clean grading after a solve timeout", async () => {
  const task = resolve(publicTask!);
  const id = basename(task);
  const root = await mkdtemp(join(tmpdir(), "swe-gold-"));
  const value = harness(root);
  const signal = AbortSignal.timeout(600_000);
  try {
    const dataset = join(root, "data");
    await cp(task, join(dataset, "tasks", id), { recursive: true });
    const benchmark = new HarborBenchmark(parseHarborConfig({ grading: "git-patch-replay", defaults: { workdir: "/app" },
      tasks: { id: "directory" }, source: { kind: "local", path: dataset } }));
    value.components.benchmark = benchmark;
    value.components.environment = new DockerEnvironment({ modelEndpoint: "https://example.invalid/v1" });
    value.components.solver.requirements = () => [];
    const solve = value.components.solver.solve.bind(value.components.solver);
    value.components.solver.solve = async (input, session, context) => {
      // The controlled solver is an oracle for this test only. Keep the official verifier unchanged.
      const applied = await readProcess(await session.start({ executable: "git", args: ["apply", "-"],
        cwd: session.workdir, env: {}, input: await readFile(join(task, "solution/gold_patch.diff")) }, signal), signal);
      expect(applied.code, applied.stderr).toBe(0);
      await solve(input, session, context);
      throw new EvaluatorError("SOLVER_AGENT_TIMEOUT", "simulated agent deadline after applying the reference diff");
    };
    const source = await benchmark.resolveSource(null, signal);
    await value.components.store.create(value.config.experiment.output.directory, { ...storeRun, source, units: testUnits([id]) }, {});
    const record = await runTask(onDemand({ runId: storeRun.runId, unitId: id, attemptId: "first", ref: { id, recordKey: "tasks/" + id },
      configFingerprint: storeRun.configFingerprint }), value.components, source, signal, { workspaceRoot: join(root, "workspaces") });
    expect(record, JSON.stringify(record.errors)).toMatchObject({ executionStatus: "completed", cleanupStatus: "cleaned",
      assessment: { status: "valid", score: 1 }, result: { payload: { solve: { observations: { incomplete: true } },
        verdict: { details: { replay: { initial: 1, applyCode: 0 } } } } } });
  } finally {
    await value.dispose();
    await rm(root, { recursive: true, force: true });
  }
}, 620_000);
