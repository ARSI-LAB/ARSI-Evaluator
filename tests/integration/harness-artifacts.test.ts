import { reporting } from "../../src/domains/harness/reporting.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { saveReport } from "../../src/application/report/index.js";
import { runEngine } from "../../src/application/run-engine.js";
import { resultDirectory } from "../../src/core/artifacts/artifacts.js";
import type { FileManifest } from "../../src/core/contracts/result.js";
import type { ProgressListener } from "../../src/core/progress/progress.js";
import { harnessResult } from "../../src/domains/harness/result.js";
import { MarkdownReporter } from "../../src/plugins/reporters/markdown.js";
import { harness } from "../fixtures/engine/fakes.js";

const deliverables = { kind: "artifacts" as const, workdir: "/workspace", paths: ["/workspace/out"], optionalPaths: ["/workspace/out"] };
const timeoutSeconds = 10;

async function fixture(options: Parameters<typeof harness>[1] = {}) {
  const root = await mkdtemp(join(tmpdir(), "harness-artifacts-"));
  const value = harness(root, options);
  onTestFinished(async () => {
    await value.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const { components, config } = value;
  const controller = new AbortController();
  config.experiment.run.unitIds = ["a"];
  config.experiment.run.timeoutSeconds = timeoutSeconds;
  const open = components.environment.prepare.bind(components.environment);
  components.environment.prepare = async (...args) => ({
    ...await open(...args), async enterPrivateAccess() {}, async resumePublicAccess() {},
  });
  async function run(onProgress?: ProgressListener) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const snapshot = await runEngine({ ...value, signal: controller.signal, ...(onProgress && { onProgress }) })
      .finally(() => vi.useRealTimers());
    const record = snapshot.records[0]!;
    const runDir = join(config.experiment.output.directory, snapshot.run.runId);
    const output = join(runDir, resultDirectory(snapshot.run, record.key));
    const files: FileManifest = JSON.parse(await readFile(join(output, "files.json"), "utf8"));
    expect(JSON.parse(await readFile(join(output, "result.json"), "utf8"))).toEqual(record);
    await saveReport(components.store, [], new MarkdownReporter([reporting]), components.protocol.codec);
    const report = await readFile(join(runDir, "report.md"), "utf8");
    return { record, output, missing: files.missing.map(file => file.path), report };
  }
  return { ...value, run, cancel: () => controller.abort(new DOMException("User cancelled", "AbortError")) };
}

function expireDeadline(signal: AbortSignal): never {
  vi.advanceTimersByTime(timeoutSeconds * 1000 + 1);
  signal.throwIfAborted();
  throw new Error("Expected the attempt deadline to interrupt the solver");
}

test.each([
  { stop: "deadline", mode: "separate", outcome: "missing" },
  { stop: "cancel", mode: "shared", outcome: "missing" },
  { stop: "deadline", mode: "shared", outcome: "partial" },
  { stop: "cancel", mode: "separate", outcome: "partial" },
  { stop: "deadline", mode: "shared", outcome: "complete" },
  { stop: "deadline", mode: "none", outcome: "not-produced" },
] as const)("$stop during solve keeps $mode artifact collection $outcome", async ({ stop, mode, outcome }) => {
  const failed = outcome === "missing" || outcome === "partial";
  const value = await fixture({ transfer: mode === "separate", ...(failed && { fail: "export" }) });
  const { benchmark, solver } = value.components;
  const prepare = benchmark.prepare.bind(benchmark);
  benchmark.prepare = async (...args) => ({
    ...await prepare(...args), verificationMode: mode, transfer: mode === "separate" ? deliverables : null,
    ...(mode === "shared" && { artifactCollection: deliverables }),
  });
  const solve = solver.solve.bind(solver);
  solver.solve = async (...args) => {
    const result = await solve(...args);
    const { paths, signal } = args[2];
    if (outcome === "partial") {
      const logs = join(paths.root, "logs/artifacts");
      await mkdir(logs, { recursive: true });
      await writeFile(join(logs, "note.txt"), "saved");
    }
    if (stop === "cancel") value.cancel();
    else expireDeadline(signal);
    signal.throwIfAborted();
    return result;
  };
  const { record, output, missing, report } = await value.run();
  const archive = "artifacts/artifacts.tar";
  expect(record).toMatchObject(stop === "deadline"
    ? { executionStatus: "timed-out", assessment: { status: "valid", score: 0, passed: false } }
    : { executionStatus: "cancelled", assessment: { status: "unavailable" } });
  expect(record.cleanupStatus).toBe("cleaned");
  expect(value.events.filter(event => event === "export")).toHaveLength(mode === "none" ? 0 : 1);
  expect(value.events).not.toContain("verify");
  if (outcome === "complete") expect(await readFile(join(output, archive), "utf8")).toBe("workspace state");
  else await expect(readFile(join(output, archive))).rejects.toMatchObject({ code: "ENOENT" });
  if (outcome === "partial") expect(await readFile(join(output, "logs/artifacts/note.txt"), "utf8")).toBe("saved");
  if (failed) expect(record.errors).toContainEqual(expect.objectContaining({
    phase: "collect", message: expect.stringContaining("injected export"),
  }));
  expect(missing).toEqual(failed ? [archive] : []);
  expect((record.collection.groups["work-products"]?.status ?? "not-produced")).toBe(outcome);
  expect(report).toContain(`| 轨迹不完整 / 产物不完整 | 0 / ${failed ? 1 : 0} |`);
});

test("an unavailable solve environment does not create an artifact obligation", async () => {
  const value = await fixture({ transfer: true, fail: "solve.environment" });
  const { record, missing, report } = await value.run();
  expect(value.events).not.toContain("export");
  expect(record).toMatchObject({ executionStatus: "failed", collection: { groups: expect.not.objectContaining({ "work-products": expect.anything() }) } });
  expect(missing).toEqual([]);
  expect(report).toContain("| 轨迹不完整 / 产物不完整 | 0 / 0 |");
});

test("cancellation during solver setup still accounts for the open workspace", async () => {
  const value = await fixture({ transfer: true, fail: "export" });
  value.components.solver.prepare = async (_session, { signal }) => {
    value.cancel();
    throw signal.reason;
  };
  const { record, missing } = await value.run();
  expect(value.events).toContain("export");
  expect(value.events).not.toContain("solve");
  expect(missing).toEqual(["artifacts/workspace.tar"]);
  expect(record).toMatchObject({ executionStatus: "cancelled", collection: { groups: { "work-products": { status: "missing" } } } });
});

test("an export interrupted by cancellation can still succeed during cleanup", async () => {
  const value = await fixture({ transfer: true });
  const { environment } = value.components;
  const open = environment.prepare.bind(environment);
  const aborted: boolean[] = [];
  environment.prepare = async (...args) => {
    const session = await open(...args);
    const exportState = session.exportState.bind(session);
    session.exportState = async (spec, target, signal) => {
      if (!aborted.length) value.cancel();
      aborted.push(signal.aborted);
      signal.throwIfAborted();
      return exportState(spec, target, signal);
    };
    return session;
  };
  const { record, output, missing, report } = await value.run();
  expect(aborted).toEqual([true, false]);
  expect(await readFile(join(output, "artifacts/workspace.tar"), "utf8")).toBe("workspace state");
  expect(missing).toEqual([]);
  expect(record).toMatchObject({ executionStatus: "cancelled", collection: { groups: { "work-products": { status: "complete" } } } });
  expect(report).toContain("| 轨迹不完整 / 产物不完整 | 0 / 0 |");
});

test("a deadline preserves required files in a solver-owned output directory", async () => {
  const value = await fixture();
  const { benchmark, solver } = value.components;
  const prepare = benchmark.prepare.bind(benchmark);
  benchmark.prepare = async (...args) => ({ ...await prepare(...args),
    artifactDirectory: { name: "submission", requiredFiles: ["answer.txt", "metadata.json"], source: "solver" } });
  const solve = solver.solve.bind(solver);
  solver.solve = async (...args) => {
    await solve(...args);
    const directory = join(args[2].paths.root, "submission/outputs");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "answer.txt"), "42");
    return expireDeadline(args[2].signal);
  };
  const { record, missing, report } = await value.run();
  expect(missing).toEqual(["submission/outputs/metadata.json"]);
  expect(record).toMatchObject({ executionStatus: "timed-out", assessment: { status: "valid", score: 0 }, collection: { groups: { "work-products": { status: "partial" } } } });
  expect(report).toContain("| 轨迹不完整 / 产物不完整 | 0 / 1 |");
});

async function multiStepFixture(archives: string[]) {
  const failures: string[] = [];
  const value = await fixture({ fail: failures });
  const { benchmark } = value.components;
  const prepare = benchmark.prepare.bind(benchmark);
  benchmark.prepare = async (...args) => {
    const base = await prepare(...args);
    const step = (name: string) => ({
      name, task: { ...base, input: { id: base.id, prompt: name }, ...(archives.includes(name) && { artifactCollection: deliverables }) },
    });
    // Harbor also exposes the first step's settings on the enclosing task.
    const first = step("first");
    return { ...first.task, steps: [first, step("second"), step("third")] };
  };
  benchmark.evaluateSteps = (_, steps) => ({ verdict: steps.at(-1)?.verdict ?? null, continue: true });
  return { ...value, failures };
}

test("cancelling initial solver setup only requires the first step's archive", async () => {
  const value = await multiStepFixture(["first", "second", "third"]);
  value.failures.push("export");
  value.components.solver.prepare = async (_session, { signal }) => {
    value.cancel();
    throw signal.reason;
  };
  const { record, missing } = await value.run();
  expect(value.events).not.toContain("solve");
  expect(value.events).toContain("export");
  expect(missing).toEqual(["steps/first/artifacts/artifacts.tar"]);
  expect(record).toMatchObject({ executionStatus: "cancelled", collection: { groups: { "work-products": { status: "missing" } } } });
});

test("cancellation before workspace handoff never attributes the first archive to another step", async () => {
  const value = await multiStepFixture(["first", "second", "third"]);
  const { record, output, missing } = await value.run(event => {
    if (event.phase === "transfer" && value.events.includes("verify")) value.cancel();
  });
  expect(record.executionStatus).toBe("cancelled");
  expect(harnessResult(record)?.steps?.map(step => step.name)).toEqual(["first"]);
  expect(value.events.filter(event => event === "export")).toHaveLength(1);
  expect(await readFile(join(output, "steps/first/artifacts/artifacts.tar"), "utf8")).toBe("workspace state");
  await expect(readFile(join(output, "steps/second/artifacts/artifacts.tar"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(missing).toEqual([]);
  expect((record.collection.groups["work-products"]?.status ?? "not-produced")).toBe("complete");
});

test("a deadline in step two checks its own archive and skips the unstarted third step", async () => {
  const value = await multiStepFixture(["first", "second", "third"]);
  const { solver } = value.components;
  const solve = solver.solve.bind(solver);
  solver.solve = async (...args) => {
    const result = await solve(...args);
    if (args[0].prompt === "second") {
      value.failures.push("export");
      expireDeadline(args[2].signal);
    }
    return result;
  };
  const { record, output, missing, report } = await value.run();
  expect(value.inputs.map(input => input.prompt)).toEqual(["first", "second"]);
  expect(await readFile(join(output, "steps/first/artifacts/artifacts.tar"), "utf8")).toBe("workspace state");
  expect(missing).toEqual(["steps/second/artifacts/artifacts.tar"]);
  expect(record).toMatchObject({ executionStatus: "timed-out", assessment: { status: "valid", score: 0 }, collection: { groups: { "work-products": { status: "partial" } } } });
  expect(report).toContain("| 轨迹不完整 / 产物不完整 | 0 / 1 |");
});

test("an earlier archive stays complete after later steps clear their workspace", async () => {
  const value = await multiStepFixture(["first"]);
  const { record, output, missing, report } = await value.run();
  expect(value.inputs.map(input => input.prompt)).toEqual(["first", "second", "third"]);
  expect(await readFile(join(output, "steps/first/artifacts/artifacts.tar"), "utf8")).toBe("workspace state");
  await expect(readFile(join(output, "artifacts/artifacts.tar"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(missing).toEqual([]);
  expect(record).toMatchObject({ executionStatus: "completed", collection: { groups: { "work-products": { status: "complete" } } } });
  expect(report).toContain("| 轨迹不完整 / 产物不完整 | 0 / 0 |");
});

test.each([false, true])("step results survive publication even when cleanup is unconfirmed (%s)", async uncertain => {
  const value = await multiStepFixture([]);
  if (uncertain) value.failures.push("solve.cleanup");
  const { record, output, missing } = await value.run();
  expect(record.cleanupStatus).toBe(uncertain ? "unconfirmed" : "cleaned");
  const inventory: FileManifest = JSON.parse(await readFile(join(output, "files.json"), "utf8"));
  for (const name of ["first", "second", "third"]) {
    const path = "steps/" + name + "/result.json";
    expect(inventory.files).toContainEqual(expect.objectContaining({ path, kind: "step-result" }));
    expect(JSON.parse(await readFile(join(output, path), "utf8"))).toMatchObject({ name });
    expect(missing).not.toContain(path);
  }
});

test("a missing archived step result is identified by its own relative path", async () => {
  const value = await multiStepFixture([]);
  const solve = value.components.solver.solve.bind(value.components.solver);
  let calls = 0;
  value.components.solver.solve = async (...args) => {
    if (++calls === 2) await rm(join(args[2].paths.root, "steps/first/result.json"));
    return solve(...args);
  };
  const { record, missing } = await value.run();
  expect(missing).toContain("steps/first/result.json");
  expect(record.collection.groups.steps).toMatchObject({ status: "partial", missing: 1, collected: 2 });
});
