import { harnessOptions } from "../configuration.js";
import type { EvaluationProtocol } from "../../../core/contracts/protocol.js";
import type { PreparedTask } from "../contracts/task.js";
import { plainObject } from "../../../core/validation/json.js";
import { EvaluatorError } from "../../../core/errors/evaluator-error.js";
import { isStreamTaskRetryEligible } from "../execution/automatic-retry.js";
import { materializeHarness } from "../execution/materialize.js";
import { executeHarness } from "../execution/execute.js";
import { harnessCodec, assessHarness, type HarnessResult } from "../result.js";
import { isHarnessBenchmark, isHarnessTask } from "../contracts.js";

export const harnessProtocol: EvaluationProtocol<PreparedTask, HarnessResult> = {
  version: "3", layoutVersion: 2, root: "tasks",
  liveTrajectory: "agent/trajectory.json",
  outputs: { execution: "agent", validation: "verifier", products: "artifacts" }, evidenceName: unit => unit.id, codec: harnessCodec,
  recovery: () => "resume",
  comparisonSettings(config) {
    const settings = harnessOptions(config.protocolOptions);
    const solver = config.components.solver;
    const service = solver?.service ? config.services[solver.service] : undefined;
    const limit = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
    return {
      solveTimeoutSeconds: settings.solveTimeoutSeconds ?? null,
      verifyTimeoutSeconds: settings.verifyTimeoutSeconds ?? null,
      scoreAfterSolveTimeout: settings.scoreAfterSolveTimeout ?? null,
      maxTokens: limit(solver?.config.maxTokens ?? service?.maxTokens),
      maxTurns: limit(solver?.config.maxTurns),
      contextWindow: limit(solver?.config.contextWindow ?? service?.contextWindow),
      maxAttempts: limit(service?.retry?.maxAttempts),
      concurrency: limit(config.scheduler.config.concurrency),
    };
  },
  networkRetry: { maxRetries: 2, eligible: isStreamTaskRetryEligible,
    message: "Model response truncated. Restarting the entire task. Previous tools will run again." },
  subject: config => config.components.solver?.service ? config.services[config.components.solver.service]?.name ?? config.components.solver.service : config.benchmark.name,
  validate(_config, benchmark) {
    if (!isHarnessBenchmark(benchmark)) throw new TypeError("Harness requires a benchmark with verification");
  },
  parseTask(value) {
    if (!isHarnessTask(value)) throw new TypeError("Invalid harness task");
    return value;
  },
  materialize: materializeHarness,
  async recover(benchmark, keys, signal, requireConfirmation) {
    if (!isHarnessBenchmark(benchmark)) throw new TypeError("Invalid harness benchmark");
    const runtime = benchmark.verificationRuntime;
    if (runtime && !runtime.recoverAttempts && requireConfirmation)
      throw new EvaluatorError("CLEANUP_FAILED", "The verifier cannot confirm recovery of previous resources");
    await runtime?.recoverAttempts?.(keys, signal);
  },
  execute: executeHarness,
  deadline(phase, stage) {
    if (phase !== "execute") return undefined;
    if (stage === "verify") return { code: "VERIFY_TIMEOUT" };
    if (stage !== "solve") return undefined;
    return {
      code: "SOLVER_AGENT_TIMEOUT", result: { solve: null, verdict: null },
      withEvidence: ({ solve, steps, task, inputAttachments }) => {
        // Preserve a single interrupted solve's counters. Step answers stay on their own steps.
        const partial = !steps && solve?.finalText === "" && plainObject(solve.observations) && solve.observations.incomplete === true;
        return {
          solve: partial ? solve : null, verdict: null,
          ...(steps && { steps }), ...(task && { task }), ...(inputAttachments && { inputAttachments }),
        };
      },
    };
  },
  incompleteEvidence(facts, missing) {
    const interrupted = facts.errors.some(error => error.code === "NETWORK_FAILURE") &&
      missing.every(file => file.kind === "trajectory" || file.kind === "session");
    const timedOut = facts.executionStatus === "timed-out" || facts.errors.some(error => error.code.endsWith("_TIMEOUT"));
    return interrupted || (!missing.length && timedOut) ? "warning" : "error";
  },
  assess: assessHarness,
};
