import { readDomainResult } from "../../../core/results/codec.js";
import { VerificationError } from "../../../core/errors/verification-error.js";
import type { EvaluationProtocol, ResultCodec, TaskSource } from "../../../core/contracts/protocol.js";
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
  schema: "operator.evaluation", version: 1,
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

export function operatorProtocol(benchmark: TaskSource): EvaluationProtocol<PreparedOperatorTask, VerifyResult> {
  if (!isOperatorBenchmark(benchmark)) throw new TypeError("Operator protocol requires a benchmark with evaluate()");
  return {
    codec: operatorCodec, version: "2", layoutVersion: 1, root: "kernels",
    subject: config => config.benchmark.name, recovery: () => "resume",
    parseTask(value) {
      if (!isPreparedOperatorTask(value)) throw new TypeError("Invalid kernel candidate");
      assertJsonValue(value.verification, "operator verification");
      return value;
    },
    async execute(task, context) {
      const session = await context.stage("environment", () => context.environments.acquire(task.environment), { phase: "environment" });
      await context.evidence.write("candidate/identity.json", JSON.stringify({ sha256: task.candidateSha256 }));
      const stopped = Promise.withResolvers<void>();
      context.resources.defer(() => stopped.promise);
      try {
        return await context.stage("evaluate", async signal => {
          try { return await benchmark.evaluate(task, session, signal); }
          finally { stopped.resolve(); }
        }, { phase: "verify" });
      } catch (error) {
        if (!(error instanceof VerificationError) || context.signal.aborted) throw error;
        context.failure("verify", error, "VERIFY_RESULT_INVALID");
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
    async materialize(value, { environment, signal }) {
      if (!isPreparedOperatorTask(value) || !environment.materialize) throw new TypeError("Invalid kernel preparation");
      const spec = await environment.materialize(value.environment, signal);
      return { ...value, environment: spec };
    },
  };
}
