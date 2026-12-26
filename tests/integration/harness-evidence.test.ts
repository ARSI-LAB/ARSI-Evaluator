import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { promisify } from "node:util";
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, test } from "vitest";
import { harnessResult, compareHarnessRuns, openHarnessEvidence, type HarnessField, type FileManifest } from "../../src/index.js";
import { resultDirectory, buildFileManifest } from "../../src/core/artifacts/artifacts.js";
import { onDemand } from "../../src/core/preparation/task-preparation.js";
import { EvaluatorError } from "../../src/core/errors/evaluator-error.js";
import { runTask } from "../../src/core/execution/run-task.js";
import { createDistributedReceiver } from "../../src/plugins/stores/distributed-receiver.js";
import { publishDiagnostic } from "../../src/core/artifacts/diagnostic.js";
import { projectRunnerInput, parseRunnerOutput } from "../../src/runtimes/pi/protocol.js";
import { readAtif } from "../../src/core/artifacts/read-atif.js";
import { LocalRunStore } from "../../src/plugins/stores/local.js";
import { startTiming } from "../../src/runtimes/shared/request-timing.mjs";
import { isHarnessPreview, type HarnessPreview } from "../../src/index.js";
import { harness, source } from "../fixtures/engine/fakes.js";
import { testUnits } from "../fixtures/results/units.js";
import { storeRun, storeRecord, storeKey, fixtureFailure, fixtureTrajectory, setHarnessVerdict } from "../fixtures/results/store-fixture.js";

const roots: string[] = [];
const disposals: (() => Promise<void>)[] = [];
async function temporary() {
  const root = await mkdtemp(join(tmpdir(), "harness-evidence-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  for (const dispose of disposals.splice(0)) await dispose();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function runEvidence(mode: "ordinary" | "invalidPolicy" | "redactedConstraint" | "unknown" | "steps" | "error" | "legacy" | "overflow" | "timeout" | "deadline" | "cancel" | "prepare" = "ordinary",
  previews?: HarnessPreview[]) {
  const controller = new AbortController();
  const root = await temporary();
  const value = harness(root);
  disposals.push(value.dispose);
  const { components } = value;
  const { benchmark, solver } = components;
  const key = { runId: storeRun.runId, unitId: "a", attemptId: "attempt" };
  const run = { ...storeRun, source, units: testUnits(["a"]) };
  if (previews) components.store.observeEvidence = (_key, kind, change) => {
    if (kind === "harness-observations" && isHarnessPreview(change)) previews.push(change);
  };
  const directory = join(value.config.experiment.output.directory, run.runId);
  const base = join(directory, resultDirectory(run, key));
  const disclosure = { prompt: true, constraints: ["limit", "referenceAnswer"], verification: "checks" } as const;
  components.referenceOrigins = { "solver.activation.skills/disabled": "disabled" };
  components.benchmark = {
    ...benchmark,
    ...(mode !== "unknown" && { publicEvidence: disclosure }),
    async prepare(...args) {
      if (mode === "prepare") throw new Error("private-prepare-failure");
      const task = await benchmark.prepare(...args);
      const input = { ...task.input, prompt: mode === "legacy" ? "Question" : "Question sk-1234567 /absolute/private/file", payload: mode === "redactedConstraint" ? { limit: "/private/restricted" } : { limit: 2,
        ignored: "private-solution", referenceAnswer: "private-solution" } };
      if (mode === "steps") return { ...task, verificationMode: "shared", steps: [
        { name: "first", task: { ...task, verificationMode: "shared", input } },
        { name: "second", task: { ...task, verificationMode: "shared", input: { ...input, prompt: "future-step" } } },
      ] };
      return { ...task, input };
    },
    discloseAnswer: () => "private-reference",
    async verify() {
      if (mode === "timeout") return { passed: true, score: 1, details: {} };
      if (mode === "error") throw new Error("/private/hidden-tests");
      return { passed: false, score: 0, details: { failedChecks: [{ name: "schema", detail: "private-diagnostic" }] } };
    },
    evaluateSteps: (_task, records) => ({ continue: false, verdict: records[0]?.verdict ?? null }),
  };
  if (mode === "invalidPolicy") Object.defineProperty(components.benchmark, "publicEvidence", {
    value: { prompt: "false", constraints: "limit", attachments: 1, verification: true },
  });
  const solve = solver.solve.bind(solver);
  solver.solve = async (input, session, context) => {
    if (previews) {
      expect(previews.at(-1)).toMatchObject({ kind: "stage", stage: "solving" });
      expect(previews.some(item => item.kind === "input")).toBe(true);
    }
    if (context.observeModelRequest) {
      const timing = startTiming("pi", context.observeModelRequest);
      timing.chunk(false, true, false);
      timing.finish("completed");
    }
    const event = { kind: "resource", type: "skill", scope: "task", source: "pi", fact: "read", name: "guide", status: "yes" };
    context.observeRuntime?.({ ...event, callId: "step-7" });
    context.observeRuntime?.({ ...event, secret: "private-diagnostic" });
    if (mode === "overflow") for (let i = 0; i < 720; i++) context.observeRuntime?.(event);
    if (mode === "timeout" || mode === "deadline") throw new EvaluatorError("SOLVER_AGENT_TIMEOUT", "private-timeout");
    if (mode === "cancel") {
      controller.abort(new Error("private-cancellation"));
      controller.signal.throwIfAborted();
    }
    return solve(input, session, context);
  };
  await components.store.create(value.config.experiment.output.directory, run, {});
  const record = await runTask(onDemand({ ...key, ref: { id: "a", recordKey: "a" }, configFingerprint: run.configFingerprint }),
    components, source, controller.signal, { protocolOptions: { includeTaskAnswer: mode === "legacy", scoreAfterSolveTimeout: mode !== "deadline" } });
  const inventory: FileManifest = JSON.parse(await readFile(join(base, "files.json"), "utf8"));
  const view = await openHarnessEvidence({ directory, unitIds: ["a"] });
  return { view, directory, key, inventory, base, record, value };
}

async function execute(mode?: Parameters<typeof runEvidence>[0]) {
  const result = await runEvidence(mode);
  const observation = result.inventory.files.find(entry => entry.kind === "harness-observations");
  if (!observation) throw new Error("Expected optional Harness observations");
  return { ...result, observation, file: join(result.base, observation.path) };
}

test.each(["steps", "ordinary", "legacy", "unknown"] as const)("public previews precede solve, omit secrets and never anticipate future inputs (%s)", async mode => {
  const seen: HarnessPreview[] = [];
  const { record } = await runEvidence(mode, seen);
  const withoutPreview = await runEvidence(mode);
  expect(record.assessment).toEqual(withoutPreview.record.assessment);
  expect(record.errors.map(e => e.code)).toEqual(withoutPreview.record.errors.map(e => e.code));
  const stages = seen.flatMap(item => item.kind === "stage" ? [item.stage] : []);
  expect(stages.slice(0, 3)).toEqual(["preparing", "solving", "awaiting_verification"]);
  // This shared-environment fixture stops before verification. Do not synthesize the missing stage.
  if (mode === "steps") expect(stages).not.toContain("verifying");
  else expect(stages[3]).toBe("verifying");
  expect(stages.at(-1)).toBe("finalizing");
  const inputs = seen.flatMap(item => item.kind === "input" ? [item.input] : []);
  expect(inputs).toHaveLength(1);
  if (mode === "unknown") expect(inputs[0]).not.toHaveProperty("prompt");
  else expect(inputs[0]).toMatchObject({ promptSource: "snapshot", prompt: mode === "legacy" ? "Question" : "Question [redacted] [path]" });
  expect(seen).toContainEqual(expect.objectContaining({ kind: "event",
    event: expect.objectContaining({ fact: "read", callId: "step-7", name: "guide" }) }));
  expect(JSON.stringify(seen)).not.toMatch(/private-|sk-1234567|absolute|Answer: 42|referenceAnswer|future-step|passed|reward/);
});

test("collects the actual public handoff without a Tracer, independent of answers, request storage and mandatory groups", async () => {
  const { view, record, inventory, key, file, observation } = await execute();
  expect(harnessResult(record)?.task).toBeUndefined();
  expect(record.collection.groups).not.toHaveProperty("harness-observations");
  expect(observation).toMatchObject({ format: "json", required: false });
  expect(inventory.inlineObservations).toBeDefined();
  const item = await view.getAttempt(key);
  expect(item).toMatchObject({ outcome: "failed", selected: true, executionStatus: "completed",
    task: { inputs: [{ prompt: "Question [redacted] [path]", constraints: { limit: 2 } }] },
    verification: { overall: { coverage: "failures_only", checks: [{ id: "schema", status: "failed" }] } },
    performance: { data: { count: 1, sources: [{ layer: "sdk", ttftMs: { observed: 1 } }] } },
    resources: { items: [{ name: "disabled", facts: { enabled: "no", read: "unknown" } },
      { name: "guide", facts: { read: "yes", invoked: "not_applicable" } }], dropped: { events: 1 } } });
  expect(item.verification?.overall.passRate).toBeUndefined();
  expect(JSON.stringify(item) + await readFile(file, "utf8")).not.toMatch(/private-|sk-1234567|absolute|Answer: 42|referenceAnswer/);
  expect(await view.readSteps(key, { limit: 1 })).toMatchObject({ total: 2, nextOffset: 1, items: [{ stepId: 1 }] });
  expect(JSON.stringify(await view.readSteps(key))).not.toContain("fixture");
  expect(await view.readEvidence(item.performance?.data?.ref ?? "")).toMatchObject({ total: 1 });
  await expect(view.readSteps(key, { messages: true })).rejects.toMatchObject({ code: "denied" });
  await expect(view.getAttempt(key, ["finalAnswer"])).rejects.toMatchObject({ code: "denied" });
});

test("a reference is scoped to one view, and the caller cannot extend its grants after open", async () => {
  const { directory, key, view, record, file } = await execute("legacy");
  expect(harnessResult(record)?.task?.answer).toBe("private-reference");
  expect(await readFile(file, "utf8")).not.toContain("Question");
  const fields: HarnessField[] = ["task", "finalAnswer", "trajectory"];
  const unitIds = ["a"];
  const scoped = await openHarnessEvidence({ directory, unitIds, fields });
  fields.push("messages");
  unitIds.push("b");
  const detail = await scoped.getAttempt(key);
  expect(detail.task).toMatchObject({ inputs: [{ promptSource: "result", prompt: "Question" }] });
  expect(JSON.stringify(detail)).not.toContain("private-reference");
  const ref = detail.finalAnswer?.ref ?? "";
  expect(await scoped.readEvidence(ref, { offset: 8 })).toMatchObject({ text: "42" });
  await expect(view.readEvidence(ref)).rejects.toMatchObject({ code: "denied" });
  await expect(scoped.readEvidence("../result.json")).rejects.toMatchObject({ code: "denied" });
  await expect(scoped.readSteps(key, { messages: true })).rejects.toMatchObject({ code: "denied" });
  await expect(scoped.listAttempts("b")).rejects.toMatchObject({ code: "denied" });
  await expect(scoped.getAttempt({ ...key, runId: "wrong" })).rejects.toMatchObject({ code: "denied" });
});

test.each(["unknown", "invalidPolicy", "redactedConstraint", "steps", "error", "overflow"] as const)("does not invent evidence or alter completion for %s", async mode => {
  const { view, key, file, observation } = await execute(mode);
  const result = await view.getAttempt(key);
  const saved = await readFile(file, "utf8");
  if (mode === "unknown" || mode === "invalidPolicy") {
    expect(saved).not.toContain("Question");
    expect(result.task?.inputs[0]).toEqual({ benchmarkStep: null });
    expect(result.verification?.overall.coverage).toBe("unsupported");
  }
  if (mode === "redactedConstraint") {
    expect(result.task?.inputs[0]).toMatchObject({ constraints: { limit: "[path]" } });
    expect(result.task?.inputs[0]).not.toHaveProperty("digest");
    expect(result.conditions?.input).toBeNull();
    expect(saved).not.toContain("/private/restricted");
  }
  if (mode === "steps") {
    expect(saved).not.toContain("future-step");
    expect(result.task?.inputs).toHaveLength(1);
    expect(result.task?.inputs[0]?.benchmarkStep).toBe("first");
    const ref = result.trajectories?.find(entry => !entry.primary)?.ref;
    if (!ref) throw new Error("Missing registered step trajectory");
    expect(await view.readSteps(key, { ref })).toMatchObject({ trajectoryId: "attempt/steps/first" });
  }
  if (mode === "error") {
    expect(result.outcome).toBe("unavailable");
    expect(JSON.stringify(result)).not.toContain("hidden-tests");
  }
  if (mode === "overflow") {
    expect(observation.size).toBeLessThan(256 * 1024);
    expect(result.resources).toMatchObject({ status: "partial" });
    expect(JSON.parse(saved).dropped.events).toBeGreaterThan(100);
    expect(result.outcome).toBe("failed");
  }
});

test.each(["prepare", "timeout", "deadline", "cancel"] as const)("separates the official grade from %s and records only executed inputs", async mode => {
  const { view, key, record } = await runEvidence(mode);
  const result = await view.getAttempt(key);
  expect(result.selected).toBe(true);
  expect(result.executionStatus).toBe(record.executionStatus);
  expect(result.task?.inputs).toHaveLength(mode === "prepare" ? 0 : 1);
  expect(JSON.stringify(result)).not.toContain("private-");
  if (mode === "timeout") {
    expect(result).toMatchObject({ outcome: "passed", timeout: "agent", executionStatus: "completed",
      assessment: { status: "valid", score: 1, passed: true } });
  } else if (mode === "deadline") {
    expect(result).toMatchObject({ outcome: "failed", timeout: "agent", executionStatus: "timed-out",
      assessment: { status: "valid", score: 0, passed: false, reason: "Agent deadline" } });
  } else {
    expect(result).toMatchObject({ outcome: "unavailable", executionStatus: mode === "cancel" ? "cancelled" : "failed" });
  }
});

test("older runs require distinct permissions for a saved prompt and observed user text, never the reference answer", async () => {
  const root = await temporary();
  const store = new LocalRunStore();
  disposals.push(() => store.close());
  await store.create(root, storeRun, {});
  const paths = await store.allocate(storeKey);
  const record = storeRecord(storeKey);
  const result = harnessResult(record);
  if (!result) throw Error("Missing fixture result");
  result.task = { prompt: "Public question", answer: "HIDDEN_answer" };
  const trace = JSON.parse(fixtureTrajectory());
  Object.assign(trace.steps[0], { message: "Agent input", source: "user" });
  Object.assign(trace.steps[1], { message: "HIDDEN_output", reasoning_content: "HIDDEN_thought" });
  await writeFile(join(paths.root, "verified.json"), JSON.stringify(trace));
  const inventory = await buildFileManifest(paths.root, []);
  for (const file of inventory.files) Object.assign(file, { kind: "trajectory", format: "atif" });
  await store.commit(record, inventory);
  await store.close();
  const options = { directory: join(root, storeRun.runId), unitIds: [storeKey.unitId] };
  const safe = await openHarnessEvidence(options);
  expect((await safe.getAttempt(storeKey)).task).toMatchObject({ status: "missing", inputs: [] });
  const scoped = await openHarnessEvidence({ ...options, fields: ["legacyPrompt", "task", "trajectory", "messages"] });
  const detail = await scoped.getAttempt(storeKey);
  expect(detail.task).toMatchObject({ status: "legacy", inputs: [{ prompt: "Public question" }] });
  const steps = await scoped.readSteps(storeKey, { messages: true });
  expect(steps.items[0]).toMatchObject({ origin: "observed_input", message: { text: "Agent input" } });
  expect(JSON.stringify([steps, detail])).not.toContain("HIDDEN");
});

test("a corrupt optional file or unrelated trajectory cannot block listing or supply fallback content", async () => {
  const { key, view, file, base } = await execute();
  await writeFile(file, "{}");
  await writeFile(join(base, "agent", "trajectory.json"), "{}");
  const result = await view.getAttempt(key);
  expect(result).toMatchObject({ outcome: "failed", issues: { observations: "integrity_failure" },
    behavior: { status: "integrity_failure" } });
  expect((await view.listCases()).total).toBe(1);
  await expect(view.readSteps(key)).rejects.toMatchObject({ code: "integrity_failure" });
  await rm(file);
  expect((await view.getAttempt(key)).issues).toMatchObject({ observations: "missing" });
});

test("untrusted inventory links cannot supply content or hide the committed score", async () => {
  const { base, directory, key } = await execute();
  await link(join(base, "files.json"), join(base, "other-inventory.json"));
  const view = await openHarnessEvidence({ directory, unitIds: [key.unitId] });
  expect((await view.listCases()).items[0]?.outcome).toBe("failed");
  expect(await view.getAttempt(key)).toMatchObject({ evidence: { status: "integrity_failure" },
    task: { status: "missing" }, performance: { status: "integrity_failure" } });
  await expect(view.readSteps(key)).rejects.toMatchObject({ code: "integrity_failure" });
});

test("custom roots, previous failures, pending remote allocations, Patch bounds, and new snapshots", async () => {
  const root = await temporary();
  const store = new LocalRunStore();
  disposals.push(() => store.close());
  const run = { ...storeRun, protocol: { ...storeRun.protocol, root: "solutions" } };
  await store.create(root, run, {});
  const first = await store.allocate(storeKey);
  const failed = storeRecord();
  failed.executionStatus = "failed";
  failed.errors = [fixtureFailure("solve", "INTERNAL_ERROR", "interrupted")];
  failed.assessment = { status: "unavailable", reason: "failed" };
  await store.commit(failed, await buildFileManifest(first.root, []));
  const key = { ...storeKey, attemptId: "retry" };
  const retry = await store.allocate(key);
  const patch = join(retry.root, "approved.diff");
  await writeFile(patch, "+x=123\n");
  await writeFile(join(retry.root, "other.json"), fixtureTrajectory([1, 2], key));
  const files = await buildFileManifest(retry.root, []);
  for (const entry of files.files) Object.assign(entry, entry.path.endsWith(".diff")
    ? { kind: "model-patch", format: "diff" } : { kind: "trajectory", format: "atif", primary: true });
  await store.commit(storeRecord(key), files);
  const pending = { ...key, unitId: "b", attemptId: "remote" };
  await store.allocate(pending);
  await store.updateRemoteAttempt({ key: pending, state: "uncollected" });
  const directory = join(root, run.runId);
  const options = { directory, unitIds: [key.unitId, "b"], fields: ["patch", "trajectory", "deliverables"] as const };
  const controller = new AbortController();
  const view = await openHarnessEvidence({ ...options, signal: controller.signal });
  expect((await view.listCases({ limit: 1 })).items[0]?.selected?.ordinal).toBe(2);
  expect((await view.listAttempts(key.unitId)).items.map(row => row.selected)).toEqual([false, true]);
  expect((await view.listAttempts("b")).items[0]).toMatchObject({ remote: "uncollected", committed: false, outcome: "pending" });
  expect((await view.readSteps(key)).total).toBe(2);
  const product = (await view.getAttempt(key)).deliverables?.items?.[0];
  const ref = product && "ref" in product ? product.ref : undefined;
  if (!ref) throw new Error("Patch reference missing");
  expect(await view.readEvidence(ref, { maxBytes: 2 })).toMatchObject({ status: "truncated", text: "+x", nextOffset: 2 });
  const alias = join(root, "external");
  await link(patch, alias);
  await expect(view.readEvidence(ref)).rejects.toMatchObject({ code: "integrity_failure" });
  if (process.platform !== "win32") {
    await rm(patch);
    await symlink(alias, patch);
    await expect(view.readEvidence(ref)).rejects.toMatchObject({ code: "integrity_failure" });
  }
  await store.allocate({ ...pending, attemptId: "replacement" });
  await expect(view.listCases()).rejects.toMatchObject({ code: "snapshot_changed" });
  controller.abort();
  await expect(view.listAttempts(key.unitId)).rejects.toMatchObject({ name: "AbortError" });
  await store.close();
  expect(await readdir(directory)).not.toContain(".writer.lock");
  expect((await (await openHarnessEvidence({ directory, unitIds: [] })).listCases()).items).toEqual([]);
  expect(await readdir(directory)).not.toContain(".writer.lock");
});

test("distributed uploads preserve the diagnostic across receipt replay without the source working directory", async () => {
  const host = await temporary(), worker = await temporary();
  const store = new LocalRunStore();
  disposals.push(() => store.close());
  await store.create(host, structuredClone(storeRun), {});
  await store.allocate(storeKey);
  const receiver = createDistributedReceiver(join(host, "transfers"), store);
  const files: FileManifest = { schemaVersion: 3, files: [], missing: [] };
  const raw = { schemaVersion: 1, key: storeKey, inputs: [], events: [
    { kind: "inventory", type: "skill", scope: "user", count: 3, source: "codex", fact: "discovered", benchmarkStep: null },
  ], dropped: { events: 0, inputs: 0, steps: [] } };
  const bytes = Buffer.from(JSON.stringify(raw));
  expect(await publishDiagnostic(worker, files, "harness-observations", "json", bytes)).toBe(true);
  const upload = { ...files, key: storeKey, transferId: storeKey.attemptId, result: storeRecord() };
  const name = "harness-observations.json";
  expect((await receiver.beginUpload(upload)).missingPaths).toEqual([name]);
  await receiver.uploadFile(upload.transferId, name, (async function* () { yield bytes; })());
  const receipt = await receiver.commitUpload(upload.transferId);
  expect(receipt.accepted).toBe(true);
  expect((await receiver.beginUpload(upload)).receipt).toEqual(receipt);
  await store.close();
  await rm(worker, { recursive: true, force: true });
  const view = await openHarnessEvidence({ directory: join(host, storeKey.runId), unitIds: [storeKey.unitId] });
  expect(await view.getAttempt(storeKey)).toMatchObject({ selected: true, outcome: "passed",
    resources: { status: "aggregate_only", inventory: [{ count: 3 }] } });
});

test("Pi discovers two Skills and reports only the exact file read, tied to the real ATIF call", async () => {
  const root = await temporary();
  const outputDir = join(root, "agent");
  const resources = join(root, "resources");
  const file = (name: string) => join(resources, "skills", name, "SKILL.md");
  for (const name of ["audit", "unused"]) {
    await mkdir(join(resources, "skills", name), { recursive: true });
    await writeFile(file(name), "---\nname: " + name + "\ndescription: Verify " + name + "\n---\nPRIVATE_DOCUMENT");
  }
  let count = 0;
  const server = createServer(async (req, res) => {
    await text(req);
    const n = ++count;
    const chunk = (choices: unknown[], usage?: object) => "data: " + JSON.stringify({
      id: "chatcmpl-" + n, object: "chat.completion.chunk", created: 1, model: "test", choices, usage,
    }) + "\n\n";
    const action = { tool_calls: [{ index: 0, id: "read-1", type: "function",
      function: { name: "read", arguments: JSON.stringify({ path: file("audit") }) } }] };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(chunk([{ index: 0, delta: { role: "assistant", ...(n === 1 ? action : { content: "ok" }) }, finish_reason: null }]));
    res.write(chunk([{ index: 0, delta: {}, finish_reason: n === 1 ? "tool_calls" : "stop" }]));
    res.write(chunk([], { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }));
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Missing port");
    const key = { ...storeKey, unitId: "unit" };
    const input = projectRunnerInput({ key, input: { id: "unit", prompt: "Use a skill" },
      auth: { value: "fixture", reference: null },
      model: { name: "test", endpoint: "http://127.0.0.1:" + address.port + "/v1", provider: null, api: "openai-completions" },
      workdir: root, outputDir, piResourcesDir: resources });
    const child = promisify(execFile)(process.execPath, ["dist/runtimes/pi/runner.js"], {
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root }, timeout: 25000,
    });
    child.child.stdin?.end(JSON.stringify(input) + "\n");
    const { stdout } = await child;
    const events = stdout.trimEnd().split("\n").map(line => parseRunnerOutput(JSON.parse(line)))
      .flatMap(item => item.type === "runtime" ? [item.event] : []);
    expect(count).toBe(2);
    expect(events).toContainEqual(expect.objectContaining({ name: "audit", scope: "user", fact: "discovered" }));
    expect(events).toContainEqual(expect.objectContaining({ name: "unused", scope: "user", fact: "discovered" }));
    expect(events).toContainEqual(expect.objectContaining({ name: "audit", scope: "user", fact: "read", callId: "read-1", status: "yes" }));
    expect(events).not.toContainEqual(expect.objectContaining({ name: "unused", fact: "read" }));
    expect(JSON.stringify(events)).not.toMatch(/PRIVATE_DOCUMENT|SKILL\.md|resources[\\/]/u);
    const trajectory = await readAtif(root, key, "agent/trajectory.json");
    expect(trajectory?.steps.flatMap(step => step.tool_calls ?? []).map(item => item.tool_call_id)).toEqual(["read-1"]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}, 30000);

test("compare scoped runs by official selection, retaining missing and unverified cases without parsing ATIF", async () => {
  const root = await temporary();
  const version = "d".repeat(64);
  async function make(runId: string, ids: string[], maxTokens = 1024) {
    const store = new LocalRunStore();
    disposals.push(() => store.close());
    const run = { ...storeRun, runId, units: testUnits(ids), runtimeProvenance: { solverResourceContent: "sha256:" + version,
      runtimeSourceContent: version }, configSummary: { model: "llm", provider: "svc", api: "openai-completions", benchmark: "exam",
      executor: "agent", hardware: "cpu", environment: "local", scheduler: "local", run: { timeoutSeconds: 60 },
      evaluation: { maxTokens } } };
    await store.create(root, run, {});
    for (const unitId of ids) {
      const key = { runId, unitId, attemptId: "attempt-" + unitId };
      const paths = await store.allocate(key);
      const record = storeRecord(key);
      const passed = runId === "new" || unitId === "unchanged";
      setHarnessVerdict(record, { passed, score: Number(passed), details: {} });
      const files: FileManifest = { schemaVersion: 3, files: [], missing: [] };
      const inputs = [{ benchmarkStep: null, prompt: "Q", promptDigest: createHash("sha256").update("Q").digest("hex"), promptSource: "snapshot",
        ...(unitId !== "unknown" && { digest: version }) }];
      const raw = { schemaVersion: 1, key, scoringId: "exam.v1", inputs, events: [], dropped: { events: 0, inputs: 0, steps: [] } };
      await publishDiagnostic(paths.root, files, "harness-observations", "json", Buffer.from(JSON.stringify(raw)));
      await store.commit(record, files);
    }
    await store.close();
    return openHarnessEvidence({ directory: join(root, runId), unitIds: ids });
  }
  const old = await make("old", ["unchanged", "fix", "unknown", "removed"]);
  const current = await make("new", ["fix", "unchanged", "unknown", "added"]);
  const diff = await compareHarnessRuns(old, current);
  expect(diff).toMatchObject({ comparable: 2, totals: { improved: 1, passed_both: 1, unverified: 1, missing: 2 } });
  expect((await compareHarnessRuns(current, current)).totals.not_independent).toBe(4);
  const otherBudget = await make("changed", ["fix"], 2048);
  expect((await compareHarnessRuns(otherBudget, current)).totals.incompatible).toBe(1);
  expect((await compareHarnessRuns(otherBudget, current, ["budget"])).totals.improved).toBe(1);
  const restricted = await openHarnessEvidence({ directory: join(root, "new"), unitIds: ["fix"], fields: ["task"] });
  await expect(compareHarnessRuns(old, restricted)).rejects.toMatchObject({ code: "denied" });
});

test("paged evidence is bounded, rejects stale metadata outside the page and revalidates references after eviction", async () => {
  const { view, key } = await execute("overflow");
  const result = await view.getAttempt(key, ["resources"]);
  const ref = result.resources && "ref" in result.resources ? result.resources.ref : null;
  if (!ref) throw new Error("Missing resource reference");
  const chunk = await view.readEvidence(ref, { maxBytes: 700, limit: 100 });
  expect(Buffer.byteLength(JSON.stringify(chunk))).toBeLessThanOrEqual(700);
  expect(chunk.nextOffset).toBeGreaterThan(0);
  await expect(view.readEvidence(ref, { maxBytes: 0 })).rejects.toMatchObject({ code: "invalid_query" });
  const root = await temporary(), store = new LocalRunStore();
  disposals.push(() => store.close());
  await store.create(root, structuredClone(storeRun), {});
  for (const unit of storeRun.units) {
    const owner = { ...storeKey, unitId: unit.id };
    const attempt = await store.allocate(owner);
    await store.commit(storeRecord(owner), await buildFileManifest(attempt.root, []));
  }
  const reader = await openHarnessEvidence({ directory: join(root, storeKey.runId),
    unitIds: storeRun.units.map(row => row.id), fields: ["finalAnswer"] });
  const answer = (await reader.getAttempt(storeKey)).finalAnswer?.ref;
  if (!answer) throw new Error("Missing authorized answer");
  await reader.listAttempts("b");
  expect(await reader.readEvidence(answer)).toMatchObject({ text: "Answer: 42" });
  await store.allocate({ ...storeKey, unitId: "b", attemptId: "new" });
  await expect(reader.listCases({ limit: 1 })).rejects.toMatchObject({ code: "snapshot_changed" });
});

test("equal official scores can have different checks, Skill evidence, tool behavior and Patch contents", async () => {
  const root = await temporary();
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  const prompt = "Check service readiness";
  async function variant(runId: string, edited: boolean) {
    const store = new LocalRunStore();
    disposals.push(() => store.close());
    const run = { ...storeRun, runId, units: testUnits(["service"]), runtimeProvenance: {
      runtimeSourceContent: digest("runtime"), solverResourceContent: "sha256:" + digest(runId) },
      configSummary: { executor: "agent", benchmark: "exam", model: "model", api: "api", provider: "provider",
        hardware: "cpu", environment: "local", scheduler: "local", run: { timeoutSeconds: 60 } } };
    await store.create(root, run, {});
    const key = { runId, unitId: "service", attemptId: "first" };
    const paths = await store.allocate(key);
    const record = storeRecord(key);
    setHarnessVerdict(record, { passed: false, score: 0, details: { coverage: "complete", checks: [
      { id: "config", status: edited ? "passed" : "failed" }, { id: "ready", status: "failed" }] } });
    const trace = JSON.parse(fixtureTrajectory([1, 2, 3], key));
    const names = edited ? ["read", "edit", "run_tests"] : ["read", "read"];
    for (const [index, function_name] of names.entries()) {
      const id = "call-" + index;
      Object.assign(trace.steps[index], { tool_calls: [{ tool_call_id: id, function_name, arguments: {} }],
        observation: { results: [{ source_call_id: id, content: "", extra: { isError: function_name === "run_tests" } }] } });
    }
    await writeFile(join(paths.root, "trace.json"), JSON.stringify(trace));
    await writeFile(join(paths.root, "service.diff"), edited ? "+port=80" : "+port=0");
    const files = await buildFileManifest(paths.root, []);
    for (const file of files.files) Object.assign(file, file.path.endsWith(".diff") ?
      { kind: "model-patch", format: "diff" } : { kind: "trajectory", format: "atif", primary: true });
    const raw = { schemaVersion: 1, key, scoringId: "exam.v1", verification: "checks", dropped: { inputs: 0, events: 0, steps: [] },
      inputs: [{ benchmarkStep: null, promptSource: "snapshot", digest: digest("exam-prompt-v1"), promptDigest: digest(prompt), prompt }],
      events: [{ kind: "resource", type: "skill", name: "debugging", scope: "user", benchmarkStep: null,
        ...(edited ? { source: "pi", fact: "read", status: "yes", callId: "call-0" } :
          { source: "runtime", fact: "materialized", status: "error", error: "installation" }) }] };
    await publishDiagnostic(paths.root, files, "harness-observations", "json", Buffer.from(JSON.stringify(raw)));
    await store.commit(record, files);
    await store.close();
    const view = await openHarnessEvidence({ directory: join(root, runId), unitIds: ["service"],
      fields: ["configuration", "task", "verification", "resources", "behavior", "trajectory", "deliverables", "patch"] });
    const detail = await view.getAttempt(key);
    const patch = detail.deliverables?.items?.find(file => file.kind === "model-patch");
    if (!patch || !("ref" in patch) || !patch.ref) throw Error("Missing Patch");
    return { view, detail, patch: await view.readEvidence(patch.ref) };
  }
  const before = await variant("base", false);
  const after = await variant("candidate", true);
  expect((await compareHarnessRuns(before.view, after.view)).totals.incompatible).toBe(1);
  expect((await compareHarnessRuns(before.view, after.view, ["resources"])).totals.failed_both).toBe(1);
  expect(before.detail.verification?.overall.passedCount).toBe(0);
  expect(after.detail.verification?.overall.passedCount).toBe(1);
  expect(before.detail.resources).toMatchObject({ items: [{ errors: 1, facts: { read: "unknown" } }] });
  expect(after.detail.resources).toMatchObject({ items: [{ errors: 0, facts: { read: "yes", loaded: "unknown" } }] });
  expect(before.detail.behavior?.data?.tools[0]?.repeated).toBe(1);
  expect(after.detail.behavior?.data).toMatchObject({ testAfterModification: "yes", lastTest: { status: "failed" } });
  expect(await after.view.readSteps(after.detail.key, { callId: "call-0" })).toMatchObject({ total: 1, items: [{ stepId: 1 }] });
  expect(before.patch).toMatchObject({ text: "+port=0" });
  expect(after.patch).toMatchObject({ text: "+port=80" });
});
