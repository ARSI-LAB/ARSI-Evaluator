import { afterEach, expect, test } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessObservations, HarnessSample, FileManifest } from "../../src/index.js";
import { compareHarnessCases, summarizeHarnessSamples } from "../../src/domains/harness/evidence/comparison.js";
import { harnessTraceRecord, projectHarnessEvidence } from "../../src/domains/harness/evidence/projection.js";
import { harnessGrade, harnessVerification } from "../../src/domains/harness/evidence/assessment.js";
import { summarizeHarnessResource } from "../../src/domains/harness/evidence/resource-summary.js";
import { resourceEvidence } from "../../src/domains/harness/evidence/resources.js";
import { analyzeHarnessTools } from "../../src/domains/harness/evidence/tools.js";
import { childSessions } from "../../src/domains/harness/evidence/sessions.js";
import { isHarnessObservations } from "../../src/domains/harness/evidence/validation.js";
import { publicText, sha256 } from "../../src/domains/harness/evidence/safety.js";
import { newTrajectory } from "../../src/core/artifacts/atif.js";
import { OptionalDiagnostic } from "../../src/core/artifacts/diagnostic.js";
import { fixtureFailure, storeKey, storeRecord, setHarnessVerdict } from "../fixtures/results/store-fixture.js";

const directories: string[] = [];
afterEach(async () => {
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});
const empty = (): HarnessObservations => ({ key: storeKey, schemaVersion: 1, inputs: [], events: [],
  dropped: { inputs: 0, events: 0, steps: [] } });

test("public prompt digests must match unmodified text even when the outer file digest is valid", () => {
  const item = { benchmarkStep: null, promptSource: "snapshot", promptDigest: sha256("original"), prompt: "altered" };
  expect(isHarnessObservations({ ...empty(), inputs: [item] }, storeKey)).toBe(false);
  expect(isHarnessObservations({ ...empty(), inputs: [{ ...item, prompt: "original" }] }, storeKey)).toBe(true);
});

test("assessment does not conflate missing, unjudged, execution or score-only with a binary failure", () => {
  const success = storeRecord();
  expect(harnessGrade(null).outcome).toBe("pending");
  expect(harnessGrade(success).outcome).toBe("passed");
  expect(harnessGrade({ ...success, assessment: { status: "valid", score: 0 } }).outcome).toBe("score_only");
  expect(harnessGrade({ ...success, executionStatus: "failed", assessment: { status: "invalid", reason: "broken" } }).outcome).toBe("unavailable");
  expect(harnessGrade({ ...success, executionStatus: "timed-out", errors: [fixtureFailure("solve", "SOLVER_AGENT_TIMEOUT", "timeout")],
    assessment: { status: "valid", passed: false, score: 0, reason: "Agent deadline" } })).toMatchObject({
    outcome: "failed", executionStatus: "timed-out", timeout: "agent", assessment: { reason: "Agent deadline", score: 0 } });
});

test("Harbor numeric components retain primary, threshold and multistep rule without private tester content", () => {
  const verdict = { score: 0.2, passed: false, details: { rewards: { exact: 0.2, format: 1 }, primary: "exact",
    passThreshold: 0.75, evidence: { scoring: "task-native-multistep", strategy: "mean", script: "PRIVATE" } } };
  const result = harnessVerification({ solve: null, verdict }, "harbor").overall;
  expect(result).toMatchObject({ coverage: "complete", strategy: "mean", threshold: 0.75, components: [
    { name: "exact", value: 0.2, primary: true }, { name: "format", value: 1, primary: false }] });
  expect(JSON.stringify(result)).not.toContain("PRIVATE");
  expect(result.passRate).toBeUndefined();
  expect(harnessVerification({ solve: null, verdict }).overall.coverage).toBe("unsupported");
});

test("live handoff retains incomplete Harbor rewards, submission failure and check reason codes", () => {
  for (const verification of ["harbor", "checks"] as const) {
    const record = storeRecord();
    const details = verification === "harbor" ? { primary: "reward", rewards: { format: 1 }, passThreshold: 0.5,
      scoring: "submission-failure-zero", evidence: { evaluator: "PRIVATE" } } :
      { checks: [{ id: "ready", group: "test", status: "failed", reasonCode: "TIMEOUT", log: "PRIVATE" }], coverage: "complete" };
    setHarnessVerdict(record, { passed: false, score: 0, details });
    const raw = { ...empty(), verification };
    const view = projectHarnessEvidence(record, raw);
    const sent = harnessTraceRecord(record, raw);
    expect(JSON.stringify(sent)).not.toContain("PRIVATE");
    if (!("harnessObservations" in sent)) throw Error("Missing diagnostics");
    expect(projectHarnessEvidence(sent.resultRecord, sent.harnessObservations)).toEqual(view);
    if (verification === "harbor") expect(view.verification.overall).toMatchObject({
      coverage: "partial", primary: "reward", rule: "submission-failure-zero", components: [{ name: "format", primary: false }] });
  }
});

test("explicit checks require a trustworthy complete denominator", () => {
  const checks = [{ id: "setup", status: "passed" }, { id: "wire", status: "failed", reasonCode: "MALFORMED" }];
  const show = (coverage: string) => harnessVerification({ solve: null, verdict: { passed: false, details: { checks, coverage } } }, "checks").overall;
  expect(show("complete")).toMatchObject({ passRate: 0.5, total: 2, passedCount: 1 });
  expect(show("partial").passRate).toBeUndefined();
  checks.push({ id: "skip", status: "skipped" });
  expect(show("complete").passRate).toBeUndefined();
  checks.push({ id: "wire", status: "failed" });
  expect(show("complete").coverage).toBe("partial");
});

test("resource origin, item versions and aggregate-only discovery remain separate", () => {
  const doc = empty();
  const item = { kind: "resource", type: "skill", name: "audit", source: "pi", status: "yes", benchmarkStep: "build" } as const;
  doc.events.push({ ...item, scope: "task", fact: "discovered" },
    { ...item, scope: "user", fact: "configured", version: { granularity: "collection", digest: "a".repeat(64) } },
    { ...item, scope: "user", fact: "configured", version: { granularity: "item", digest: "b".repeat(64) } },
    { ...item, scope: "user", fact: "read", status: "error", callId: "r1", error: "read" },
    { ...item, scope: "workspace", fact: "read", callId: "r2" },
    { ...item, type: "mcp", scope: "task", fact: "invoked", callId: "m1" },
    { ...item, type: "mcp", scope: "task", fact: "finished", status: "error", callId: "m1", error: "call" },
    { kind: "inventory", source: "codex", scope: "user", type: "skill", fact: "discovered", count: 7, benchmarkStep: null });
  expect(isHarnessObservations(doc, storeKey)).toBe(true);
  expect(isHarnessObservations(doc, { ...storeKey, unitId: "b" })).toBe(false);
  const resources = resourceEvidence(doc);
  expect(resources.items).toHaveLength(6);
  expect(resources.items[0]?.facts).toMatchObject({ discovered: "yes", read: "unknown", invoked: "not_applicable" });
  expect(resources.items[1]?.facts.discovered).toBe("unknown");
  expect(resources.items[3]).toMatchObject({ errors: 1, facts: { read: "unknown" } });
  expect(resources.items[4]).toMatchObject({ facts: { read: "yes", loaded: "unknown" } });
  expect(resources.items[5]).toMatchObject({ errors: 1, facts: { invoked: "yes", finished: "unknown" } });
  expect(resources.coverage.find(c => c.fact === "read")).toMatchObject({ observedResources: 5, decidable: 1, positive: 1 });
  expect(resourceEvidence({ ...empty(), events: resources.inventory }).status).toBe("aggregate_only");
  expect(isHarnessObservations({ ...doc, events: [{ ...item, scope: "user", fact: "read", args: "private" }] }, storeKey)).toBe(false);
  expect(isHarnessObservations({ ...doc, events: [{ ...item, scope: "user", fact: "read", name: "sk-123456789" }] }, storeKey)).toBe(false);
});

test("existing repeat and recovery rules, parallel ambiguity, lost results and explicit write/test evidence", () => {
  function step(id: number, name: string, status?: string) {
    const call = String(id);
    return { step_id: id, tool_calls: [{ tool_call_id: call, function_name: name, arguments: { command: "pytest" } }],
      observation: { results: status === undefined ? [] : [{ source_call_id: call, extra: { status,
        timing_source: id === 2 ? "runtime" : "inferred", started_at: "2026-01-01T00:00:00.000Z", ended_at: "2026-01-01T00:00:00.024Z" } }] } };
  }
  const work = [step(1, "read", "error"), step(2, "read", "failed"), step(3, "read", "completed"),
    step(4, "read"), step(5, "read", "unknown"), step(6, "write", "completed"), step(7, "bash", "completed")];
  const summary = analyzeHarnessTools([...work, { observation: { results: [{ source_call_id: "orphan" }] } }]);
  expect(summary.tools[0]).toMatchObject({ calls: 5, repeated: 4, recovered: 1, timed: 1, durationMs: 24, missing: 1, unknown: 1 });
  expect(summary).toMatchObject({ longestObservedFailureStreak: 2, unmatchedResults: 1, testAfterModification: "unknown",
    firstModification: { stepId: 6 }, shellTestHints: [{ stepId: 7 }], lastTest: null });
  const testRun = step(8, "run_tests", "failed");
  expect(analyzeHarnessTools([...work, testRun])).toMatchObject({ testAfterModification: "yes", lastTest: { status: "failed" } });
  const edit = step(9, "edit", "completed");
  const parallel = analyzeHarnessTools([{ step_id: 1, tool_calls: [...testRun.tool_calls, ...edit.tool_calls],
    observation: { results: [...testRun.observation.results, ...edit.observation.results] } }]);
  expect(parallel).toMatchObject({ testAfterModification: "unknown", firstTool: null, firstModification: null, parallelSteps: 1 });
});

test("child usage requires a unique parent call, child session and response, with no total addition or cumulative allocation", () => {
  const doc = newTrajectory(storeKey);
  const step = { step_id: 1, source: "agent" as const, timestamp: new Date().toISOString(), message: "",
    tool_calls: [{ tool_call_id: "launch", function_name: "delegate", arguments: {} }] };
  doc.steps.push(step);
  const row = { type: "assistant", session_id: "child", parent_session_id: "parent", parent_tool_use_id: "launch",
    message: { id: "r1", usage: { totalTokens: 20 } } };
  doc.extra.native_events = [row, row, { ...row, message: { id: "r2", usage: { totalTokens: 55, cumulative: true } } },
    { ...row, session_id: "another", message: { usage: { totalTokens: 80 } } }];
  expect(childSessions(doc, 100)).toMatchObject({ sessions: 1, coverage: "partial", attributedChildTokens: 20, totalTokens: 100,
    unattributedTokens: 80, unresolved: 1 });
  expect(childSessions(doc, 10)).toMatchObject({ inconsistent: true, attributedChildTokens: null, unattributedTokens: null });
  expect(childSessions(newTrajectory(storeKey), 50)).toMatchObject({ sessions: null, attributedChildTokens: null, unattributedTokens: 50 });
  doc.steps.push({ ...step, step_id: 2 });
  expect(childSessions(doc, 100).sessions).toBeNull();
});

test("only compatible independent samples enter the four binary transitions", () => {
  function sample(runId: string, pass: boolean): HarnessSample {
    return { key: { ...storeKey, runId }, outcome: pass ? "passed" : "failed", selected: true,
      conditions: { model: "one", runtime: "same", resources: "same", input: "same", steps: "same",
        scoring: "same", source: "same", budget: "same", environment: "same", protocol: "same" } };
  }
  const pass = sample("1", true), fail = sample("2", false);
  expect(compareHarnessCases(pass, fail).transition).toBe("regressed");
  expect(compareHarnessCases(fail, pass).transition).toBe("improved");
  expect(compareHarnessCases(pass, sample("3", true)).transition).toBe("passed_both");
  expect(compareHarnessCases(fail, sample("4", false)).transition).toBe("failed_both");
  expect(compareHarnessCases(pass, null).transition).toBe("missing");
  expect(compareHarnessCases(pass, { ...fail, outcome: "score_only" }).transition).toBe("score_only");
  expect(compareHarnessCases(pass, { ...fail, selected: false }).transition).toBe("not_independent");
  expect(compareHarnessCases(pass, sample("1", false)).transition).toBe("not_independent");
  fail.conditions.resources = "modified";
  expect(compareHarnessCases(pass, fail).transition).toBe("incompatible");
  expect(compareHarnessCases(pass, fail, ["resources"]).transition).toBe("regressed");
  fail.conditions.input = null;
  expect(compareHarnessCases(pass, fail, ["resources"]).transition).toBe("unverified");
  fail.conditions.source = "different";
  expect(compareHarnessCases(pass, fail, ["resources"]).transition).toBe("incompatible");
  expect(summarizeHarnessSamples([pass, pass, fail, { ...fail, selected: false }])).toMatchObject({
    excluded: 2, runs: [{ runId: "1", binary: 1, passed: 1 }, { runId: "2", binary: 1, passed: 0 }] });
});

test("optional publication freezes data and leaves no inventory entry for a late, failed or oversized writer", async () => {
  const root = await mkdtemp(join(tmpdir(), "optional-diagnostic-"));
  directories.push(root);
  for (const value of [() => { throw Error("broken sink"); }, () => "x".repeat(256 * 1024), () => "ok"]) {
    const files: FileManifest = { schemaVersion: 3, files: [], missing: [] };
    const source = new OptionalDiagnostic();
    source.register("fixture-observations", value);
    source.stop(() => {});
    const sealed = await source.seal(join(root, "absent"), files);
    expect(sealed).toBe(false);
    expect(files.files).toEqual([]);
  }
  expect(publicText("password=secret /host/private sk-12345678 C:\\Users\\secret")).not.toMatch(/secret|private|sk-/);
});

test("resource rates use distinct attempts, explicit availability and unambiguous call identities", () => {
  const target = { type: "skill", name: "audit", scope: "user" } as const;
  const event = { kind: "resource", ...target, source: "pi", benchmarkStep: null, status: "yes" } as const;
  function sample(id: string, events: HarnessObservations["events"]) {
    return { key: { ...storeKey, attemptId: id }, resources: resourceEvidence({ ...empty(), events }) };
  }
  const available = { ...event, fact: "available" } as const;
  const first = sample("first", [available, { ...event, fact: "read" }]);
  const second = sample("second", [available, { ...event, fact: "read", status: "no" }]);
  const disabled = sample("disabled", [{ ...event, fact: "enabled", status: "no" }]);
  const unknown = sample("unknown", [{ ...event, fact: "discovered" }]);
  const aggregate = summarizeHarnessResource(target, [first, second, disabled, unknown, first]);
  expect(aggregate).toMatchObject({ attempts: 4, duplicates: 1, read: { denominator: 2, rate: 0.5,
    coverage: 0.5, unavailable: 1, unknown: 1 }, loaded: { denominator: 0, rate: null } });
  const begin = { ...event, type: "mcp", fact: "invoked", callId: "c1" } as const;
  const failed = { ...begin, fact: "finished", status: "error" } as const;
  const result = summarizeHarnessResource({ ...target, type: "mcp" }, [sample("one", [begin, failed]),
    sample("two", [begin, { ...failed, status: "yes" }]), sample("three", [begin, begin, failed])]);
  expect(result.calls).toMatchObject({ denominator: 2, successRate: 0.5, unresolved: 1 });
  expect(result.read.notApplicable).toBe(3);
});

test("overlapping ACP requests cannot inherit a delayed session usage counter", () => {
  const doc = newTrajectory(storeKey);
  doc.steps.push({ step_id: 1, source: "agent", timestamp: new Date().toISOString(), message: "",
    tool_calls: [{ tool_call_id: "launch", function_name: "delegate", arguments: {} }] });
  const event = (executionId: string, phase: string) => ({
    message: { params: { sessionId: "parent", update: { sessionUpdate: "agent_message_chunk", content: { text: "" },
      _meta: { parentToolCallId: "launch", ...(phase ? { executionLifecycle: { kind: "request", phase, executionId,
        subagentId: "sub", sessionId: "parent", outcome: "success" } } : { usage: { totalTokens: 34 } }) } } } },
  });
  doc.extra.native_events = [event("a", "started"), event("b", "started"), event("a", "ended"), event("b", "ended"), event("", "")];
  expect(childSessions(doc, 80)).toMatchObject({ sessions: 1, attributedChildTokens: null, unattributedTokens: 80 });
  doc.extra.native_events = [event("a", "started"), event("a", "ended"), event("", "")];
  expect(childSessions(doc, 80)).toMatchObject({ sessions: 1, attributedChildTokens: 34, unattributedTokens: 46 });
});
