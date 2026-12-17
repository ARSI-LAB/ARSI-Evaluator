import { privateAccess } from "../../../core/validation/environment-access.js";
import { rmdir } from "node:fs/promises";
import type { ProtocolContext } from "../../../core/contracts/protocol.js";
import { readDomainResult } from "../../../core/results/codec.js";
import { VerificationError } from "../../../core/errors/verification-error.js";
import type { EvaluationProtocol, ResultCodec, UnitSource } from "../../../core/contracts/protocol.js";
import type { VerifyResult } from "../../shared/verdict.js";
import type { AttemptRecord } from "../../../core/contracts/result.js";
import { assertVerifyResult } from "../../shared/verdict.js";
import { assertJsonValue } from "../../../core/validation/input.js";
import { isOperatorBenchmark, type PreparedOperatorTask } from "../contracts.js";

function isPreparedOperatorTask(value: unknown): value is PreparedOperatorTask {
  return !!value && typeof value === "object" && "id" in value && typeof value.id === "string" &&
    "candidateSha256" in value && typeof value.candidateSha256 === "string" && /^[a-f0-9]{64}$/u.test(value.candidateSha256) &&
    "environment" in value && !!value.environment && typeof value.environment === "object" && "verification" in value;
}

export const operatorCodec: ResultCodec<VerifyResult> = {
  schema: "operator.evaluation", version: 2,
  parse(value) { assertVerifyResult(value); return value; },
  validateAssessment(result, assessment) {
    if (assessment.status === "valid" &&
      (assessment.passed !== (result.passed ?? undefined) || assessment.score !== result.score))
      throw new TypeError("Inconsistent operator assessment");
  },
};

export function operatorResult(record: AttemptRecord) {
  return readDomainResult(record, operatorCodec);
}

export function operatorProtocol(benchmark: UnitSource): EvaluationProtocol<PreparedOperatorTask, VerifyResult> {
  if (!isOperatorBenchmark(benchmark)) throw new TypeError("Operator protocol requires a benchmark with evaluate()");
  return {
    codec: operatorCodec, version: "3", layoutVersion: 2, root: "kernels", evidenceName: unit => unit.id,
    outputs: { execution: "profiling", validation: "logs", products: "outputs" },
    subject: config => config.benchmark.name, recovery: () => "resume",
    parseTask(value) {
      if (!isPreparedOperatorTask(value)) throw new TypeError("Invalid kernel candidate");
      assertJsonValue(value.verification, "operator verification");
      return value;
    },
    async execute(task, context) {
      context.resources.plan([{ id: "empty-directories", phase: "release", async run() {
        for (const dir of [context.paths.execution, context.paths.validation]) {
          await rmdir(dir).catch(error => {
            if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
          });
        }
      } }]);
      const session = await context.activity("environment", async () => (await context.environments.acquire({ spec: task.environment, stage: "kernel", access: privateAccess })).value, { phase: "environment" });
      context.evidence.register("candidate/identity.json", { kind: "candidate-identity", group: "candidate", format: "json", required: true });
      context.evidence.register("logs", { kind: "log" }, true);
      context.evidence.register("profiling/raw", { kind: "profiler-trace", stage: "profiling", group: "profiler-trace" }, true);
      context.evidence.register("profiling/raw.json", { kind: "profile-data", stage: "profiling", group: "profiler-trace", format: "json" });
      context.evidence.register("profiling/summary.json", { kind: "profile-summary", stage: "profiling", group: "profiler-trace", format: "json" });
      await context.evidence.write("candidate/identity.json", JSON.stringify({ sha256: task.candidateSha256 }));
      try {
        return await context.runStage({ id: "evaluate" }, async stage => {
          const candidate = await stage.resources.acquire({
            ownership: "borrowed", key: "candidate", acquire: async () => task,
          });
          const result = await stage.activity("kernel", signal =>
            benchmark.evaluate(candidate.value, session, signal, value => archiveKernel(context, value)));
          stage.evidence.checkpoint(result);
          return result;
        });
      } catch (error) {
        if (!(error instanceof VerificationError) || context.signal.aborted) throw error;
        context.failure("execute", error, "VERIFY_RESULT_INVALID", undefined, undefined, undefined, { stage: "evaluate" });
        return { passed: null, details: context.redact(error.evidence) };
      }
    },
    assess(result, facts) {
      if (facts.executionStatus !== "completed") return { status: "invalid", reason: facts.errors[0]?.code ?? "Evaluation failed" };
      if (result.details && typeof result.details === "object" && !Array.isArray(result.details) && result.details.status === "unavailable")
        return { status: "unavailable", reason: "Missing measurement" };
      return { status: "valid", ...(result.passed !== null && { passed: result.passed }),
        ...(result.score !== undefined && { score: result.score }) };
    },
    async materialize(value, { environment, prepareEnvironment }) {
      return prepareEnvironment("kernel", async signal => {
        if (!isPreparedOperatorTask(value) || !environment.materialize) throw new TypeError("Invalid kernel preparation");
        const spec = await environment.materialize(value.environment, signal, undefined, undefined, { unitId: value.id, access: privateAccess });
        return { ...value, environment: spec };
      });
    },
  };
}

/** Archive the verified worker response once, without replaying the candidate. */
async function archiveKernel(context: ProtocolContext, value: Record<string, unknown>) {
  const { timingScope, referenceMs, candidateMs, speedup, ...check } = value;
  const save = async (stage: string, data: Record<string, unknown>) => {
    const path = stage + "/result.json";
    context.evidence.register(path, { kind: stage === "performance" ? "timing-samples" : "precision",
      stage, group: stage === "performance" ? "timing" : "correctness", format: "json", required: true });
    await context.evidence.write(path, JSON.stringify(data));
  };
  if (value.operation === "precision" || value.operation === "evaluate") await save("correctness", check);
  if (value.operation === "evaluate") {
    if (candidateMs != null || referenceMs != null) {
      const { operation, candidateSha256, referenceKind, status, error } = check;
      await save("performance", { operation, candidateSha256, referenceKind, status, error, timingScope, referenceMs, candidateMs, speedup });
    }
  } else if (value.operation !== "precision") await save("performance", value);
}
