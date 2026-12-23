import { mkdir } from "node:fs/promises";
import type { EvaluationProtocol, ResultCodec } from "../../../core/contracts/protocol.js";
import { expectNonEmptyString, expectRecord, rejectUnknown } from "../../../core/validation/input.js";
import { privateAccess } from "../../../core/validation/environment-access.js";
import { assertVerifyResult, type VerifyResult } from "../../shared/verdict.js";
import { isHarnessBenchmark, isHarnessTask } from "../contracts.js";
import type { PreparedTask } from "../contracts/task.js";
import { readSourcePatch } from "./patch-source.js";
import { replayPatch, savePatch } from "../execution/patch-grading.js";

type ReplayResult = {
  sourceRun: string;
  sourceAttempt: string;
  sha256: string;
  verdict: VerifyResult;
};

export function replayOptions(input: Record<string, unknown>) {
  rejectUnknown(input, ["sourceRun"], "patch-replay");
  return { sourceRun: expectNonEmptyString(input.sourceRun, "evaluation.sourceRun") };
}

const codec: ResultCodec<ReplayResult> = {
  schema: "patch-replay.result", version: 1,
  parse(value) {
    const data = expectRecord(value, "patch replay result");
    rejectUnknown(data, ["sourceRun", "sourceAttempt", "sha256", "verdict"], "patch replay result");
    const sourceRun = expectNonEmptyString(data.sourceRun, "sourceRun");
    const sourceAttempt = expectNonEmptyString(data.sourceAttempt, "sourceAttempt");
    const sha256 = expectNonEmptyString(data.sha256, "sha256");
    assertVerifyResult(data.verdict);
    const { score, passed } = data.verdict;
    if (!/^[a-f0-9]{64}$/u.test(sha256) || (score !== 0 && score !== 1) || passed !== (score === 1))
      throw new TypeError("Invalid patch replay verdict");
    return { sourceRun, sourceAttempt, sha256, verdict: data.verdict };
  },
  validateAssessment(result, assessment, facts) {
    if (assessment.status === "valid" && (facts.executionStatus !== "completed" ||
      result.verdict.score !== assessment.score || result.verdict.passed !== assessment.passed))
      throw new TypeError("Inconsistent patch replay score");
  },
};

export const patchReplay: EvaluationProtocol<PreparedTask, ReplayResult> = {
  version: "1", layoutVersion: 2, root: "tasks", codec,
  outputs: { execution: "replay", validation: "verifier", products: "artifacts" },
  subject: config => config.benchmark.name,
  evidenceName: unit => unit.id,
  recovery: () => "resume",
  validate(config, benchmark) {
    replayOptions(config.protocolOptions ?? {});
    if (!isHarnessBenchmark(benchmark) || !benchmark.verifyPatch || config.environment.name !== "docker")
      throw new TypeError("Patch replay requires a Docker patch benchmark");
  },
  parseTask(value) {
    if (!isHarnessTask(value) || !value.patchGrading || !value.verifyEnv || !value.replay)
      throw new TypeError("Missing patch replay assignment");
    return value;
  },
  async materialize(task, context) {
    if (!isHarnessTask(task) || !task.verifyEnv || !context.environment.materialize)
      throw new TypeError("Missing patch verification environment");
    const spec = task.verifyEnv;
    const materialize = context.environment.materialize.bind(context.environment);
    const verifyEnv = await context.prepareEnvironment("verify", signal =>
      materialize(spec, signal, undefined, undefined, { unitId: task.id, access: privateAccess }),
      task.preparationTimeoutSeconds?.verify);
    return { ...task, verifyEnv };
  },
  async execute(task, host) {
    const { replay, verifyEnv } = task;
    if (!replay || !verifyEnv) throw new Error("Missing replay input");
    const bytes = await readSourcePatch(replay, task.id, host.signal);
    await Promise.all([host.paths.validation, host.paths.products, host.paths.execution].map(path => mkdir(path, { recursive: true })));
    host.evidence.register("verifier", { kind: "verification" }, true);
    const patch = await savePatch(host, bytes, replay.heads);
    return host.runStage({ id: "verify" }, async scope => {
      const lease = await host.environments.acquire({ stage: "verify", access: privateAccess, spec: verifyEnv, scope, signal: scope.signal });
      const verdict = await host.activity("replay", signal =>
        replayPatch(host, task, lease.value, patch, replay.initial, AbortSignal.any([signal, AbortSignal.timeout(3_000_000)])), { phase: "execute", stage: "verify", message: "Replay saved patch", signal: scope.signal });
      return { sourceRun: replay.runId, sourceAttempt: replay.attemptId, sha256: patch.sha256, verdict };
    });
  },
  assess(result, facts) {
    if (facts.executionStatus !== "completed") return { status: "unavailable", reason: "Replay did not complete" };
    return { status: "valid", passed: result.verdict.score === 1, score: result.verdict.score === 1 ? 1 : 0 };
  },
};
