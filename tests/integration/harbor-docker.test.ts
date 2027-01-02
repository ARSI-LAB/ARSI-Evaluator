import { executionAccess, privateAccess } from "../../src/core/validation/environment-access.js";
import { testUnits } from "../fixtures/results/units.js";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { consumeCodex } from "../../src/runtimes/codex/protocol.js";
import { expect, test } from "vitest";
import { DockerEnvironment } from "../../src/plugins/environments/docker/environment.js";
import { HarborShellVerifier } from "../../src/domains/harness/verifiers/shell.js";
import { readProcess } from "../../src/infrastructure/process/output.js";
import type { EnvironmentSession, EnvironmentSpec } from "../../src/core/contracts/environment.js";
import { writeFixture } from "../fixtures/dataset-tasks.js";
import { HarborBenchmark, parseHarborConfig } from "../../src/domains/harness/benchmarks/protocols/harbor/index.js";
import { runTask } from "../../src/core/execution/run-task.js";
import { onDemand } from "../../src/core/preparation/task-preparation.js";
import { harness } from "../fixtures/engine/fakes.js";
import { storeRun } from "../fixtures/results/store-fixture.js";
import { unitDigest } from "../../src/core/artifacts/artifacts.js";

const enabled = process.env.EVALUATOR_HARBOR_DOCKER_TESTS === "1";
const base: EnvironmentSpec = { image: "node:24.22.1-bookworm-slim", workdir: "/app", runtime: [], initialFiles: [], network: "none" };
const signal = () => AbortSignal.timeout(120_000);
// Native events describe one call. The relay observes both HTTP responses.
const usageFixture = `
  import { createServer } from "node:http";
  import { once } from "node:events";
  import { startModelRelay } from "./model-relay.mjs";
  const usage = { input_tokens: 10, output_tokens: 2, total_tokens: 12 };
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    req.resume();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ usage }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const relay = await startModelRelay({ api: "openai-responses", baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
    apiKey: "fixture", token: "local", captureUsage: true });
  try {
    for (let n = 0; n < 2; n++) {
      const response = await fetch(relay.endpoint + "/responses", { method: "POST",
        headers: { authorization: "Bearer local", "content-type": "application/json" }, body: "{}" });
      if (!response.ok) throw Error("Relay failed");
      await response.text();
    }
    if (calls !== 2) throw Error("Unexpected request count");
    for (const event of [{ type: "turn.started" }, { type: "item.completed", item: { type: "agent_message", text: "ok" } },
      { type: "turn.completed", usage }, { type: "evaluator.model_usage", ...relay.snapshot() }])
      console.log(JSON.stringify(event));
  } finally { relay.close(); server.closeAllConnections(); server.close(); }
`;
async function exec(session: EnvironmentSession, command: string) {
  return readProcess(await session.start({ executable: "bash", args: ["-c", command], cwd: session.workdir, env: {}, input: null }, signal()), signal());
}

test.skipIf(!enabled).each(["shared", "separate"] as const)("Harbor Docker %s grading without artifact collection keeps logs and does not create a delivery archive", async mode => {
  const root = await mkdtemp(join(tmpdir(), "harbor-unconfigured-artifacts-"));
  const value = harness(root);
  try {
    const dataset = join(root, "dataset");
    const image = process.env.EVALUATOR_DOCKER_TEST_IMAGE ?? base.image;
    await writeFixture(dataset, {
      "tasks/example/task.toml": `${mode === "shared" ? "artifacts = []\n" : ""}[task]\nname="bench/example"\n[environment]\ndocker_image="${image}"\nworkdir="/workspace"\n[verifier]\nenvironment_mode="${mode}"\n`,
      "tasks/example/instruction.md": "Write /workspace/output/result.md.\n",
      "tasks/example/tests/test.sh": "set -eu\nhostname > /logs/verifier/hostname\n" +
        (mode === "shared" ? 'test "$(cat /workspace/output/result.md)" = answer\n' : 'test ! -e /workspace/output/result.md\n') +
        'printf \'{"reward":1}\' > /logs/verifier/reward.json\n',
    });
    value.components.benchmark = new HarborBenchmark(parseHarborConfig({ source: { kind: "local", path: dataset }, cacheDir: join(root, "cache") }));
    value.components.environment = new DockerEnvironment();
    const source = await value.components.benchmark.resolveSource(null, signal());
    const refs = [];
    for await (const ref of value.components.benchmark.enumerate(source, signal())) refs.push(ref);
    const ref = refs[0]; if (!ref) throw new Error("Missing test task");
    let solverHost = "";
    value.components.solver.solve = async (_input, session, context) => {
      solverHost = (await exec(session, "hostname")).stdout.trim();
      expect((await exec(session, "mkdir -p /workspace/output; printf answer > /workspace/output/result.md; echo solve-log")).code).toBe(0);
      await session.upload(resolve("src/runtimes/shared/assets/model-relay.mjs"), "/workspace/model-relay.mjs", context.signal);
      const handle = await session.start({ executable: "node", args: ["--input-type=module", "-e", usageFixture],
        cwd: session.workdir, env: {}, input: null }, context.signal);
      return consumeCodex(handle, context, "fixture");
    };
    await value.components.store.create(value.config.experiment.output.directory, { ...storeRun, source, units: testUnits([ref.id]) }, {});
    const record = await runTask(onDemand({ runId: storeRun.runId, unitId: ref.id, attemptId: "first", ref, configFingerprint: storeRun.configFingerprint }),
      value.components, source, signal(), { workspaceRoot: process.env.EVALUATOR_WORKSPACE_ROOT ?? join(root, "workspaces") });
    expect(record, JSON.stringify(record.errors)).toMatchObject({ executionStatus: "completed", assessment: { status: "valid" }, result: { payload: { verdict: { score: 1 } } }, cleanupStatus: "cleaned", collection: { groups: { "execution-trace": { status: "complete" } } } });
    expect(record.warnings ?? []).toEqual([]);
    const attempt = join(value.config.experiment.output.directory, storeRun.runId, "tasks", unitDigest(ref.id), "attempts/first");
    expect(JSON.parse(await readFile(join(attempt, "verifier/reward.json"), "utf8"))).toEqual({ reward: 1 });
    const verifierHost = (await readFile(join(attempt, "verifier/hostname"), "utf8")).trim();
    expect(solverHost).toBeTruthy();
    expect(verifierHost).toBeTruthy();
    expect(verifierHost === solverHost).toBe(mode === "shared");
    expect(record.result).toMatchObject({ payload: { solve: { usage: { inputTokens: 20, outputTokens: 4, totalTokens: 24 },
      observations: { tokenAccounting: { source: "model-relay", complete: true, requests: 2, reported: 2 } } } } });
    expect(await readFile(join(attempt, "agent/session.jsonl"), "utf8")).toContain("turn.completed");
    expect(JSON.parse(await readFile(join(attempt, "agent/trajectory.json"), "utf8")))
      .toMatchObject({ final_metrics: { extra: { total_tokens: 24 } } });
    await expect(access(join(attempt, "artifacts/artifacts.tar"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await value.dispose(); await rm(root, { recursive: true, force: true }); }
}, 180_000);

test.skipIf(!enabled)("Harbor Docker shared verification preserves deliverables and admits private tests only after solve", async () => {
  const root = await mkdtemp(join(tmpdir(), "harbor-docker-")); const environment = new DockerEnvironment(); let session: EnvironmentSession | undefined;
  try {
    const paths = { root, execution: join(root, "agent"), validation: join(root, "verifier"), products: join(root, "artifacts") };
    session = await environment.prepare({ ...base, sharedLogs: true }, paths, executionAccess, signal());
    expect((await exec(session, "test ! -f /tests/test.sh; mkdir -p /logs/artifacts; echo answer > /app/answer; echo output > /logs/artifacts/result.txt")).code).toBe(0);
    await writeFixture(root, { "task/tests/test.sh": 'test "$(cat /app/answer)" = answer || exit 5\nprintf \'{"reward":0.5,"f2p":1}\' > /logs/verifier/reward.json\nexit 1\n' });
    await session.enterPrivateAccess!("none", signal());
    const verifier = new HarborShellVerifier();
    const descriptor = await verifier.prepare({ id: "shared", taskDir: join(root, "task"), datasetDir: root, workdir: "/app", timeoutSeconds: 30 }, signal());
    expect(await verifier.verify({ descriptor, env: {} }, session, signal())).toMatchObject({ rewards: { reward: 0.5, f2p: 1 }, details: { exitCode: 1 } });
    expect((await readFile(join(root, "logs/artifacts/result.txt"), "utf8")).trim()).toBe("output");
    expect(JSON.parse(await readFile(join(paths.validation, "reward.json"), "utf8"))).toEqual({ reward: 0.5, f2p: 1 });
  } finally { await session?.dispose(signal()); await rm(root, { recursive: true, force: true }); }
}, 180_000);

test.skipIf(!enabled)("Harbor Docker separate verification restores a declared file with a different workdir", async () => {
  const root = await mkdtemp(join(tmpdir(), "harbor-artifacts-")); const environment = new DockerEnvironment(); const sessions: EnvironmentSession[] = [];
  try {
    const paths = { root, execution: join(root, "agent"), validation: join(root, "verifier"), products: join(root, "artifacts") };
    const solve = await environment.prepare(base, paths, executionAccess, signal()); sessions.push(solve);
    await solve.enterPrivateAccess!(undefined, signal());
    expect((await exec(solve, "mkdir -p /logs/artifacts; printf patch > /logs/artifacts/model.patch")).code).toBe(0);
    await solve.quiesce!(signal());
    const artifact = await solve.exportState({ kind: "artifacts", workdir: "/app", paths: ["/logs/artifacts/model.patch"] }, join(paths.products, "artifacts.tar"), signal());
    const verify = await environment.prepare({ ...base, workdir: "/grading" }, paths, privateAccess, signal()); sessions.push(verify);
    await verify.restoreState(artifact, signal());
    expect((await exec(verify, "cat /logs/artifacts/model.patch")).stdout).toBe("patch");
    await expect(solve.exportState({ kind: "artifacts", workdir: "/app", paths: ["/logs/artifacts/missing"] }, join(paths.products, "missing.tar"), signal())).rejects.toThrow();
  } finally { await Promise.all(sessions.map(session => session.dispose(signal()))); await rm(root, { recursive: true, force: true }); }
}, 180_000);
