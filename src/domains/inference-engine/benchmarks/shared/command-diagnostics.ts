import type { DoctorContext } from "../../../../core/contracts/experiment-commands.js";
import { expectRecord } from "../../../../core/validation/input.js";
import { checkInferenceService, localProbePython, probeSshArgs } from "../../../../runtimes/agentx/service-probe.js";

export async function diagnoseServiceWorkload(_config: unknown, context: DoctorContext) {
  const { benchmark, components: { driver: solver } } = context.experiment;
  if (!solver) throw new TypeError("Missing inference driver");
  if (!benchmark.config.measurementMode || !solver.service) return;
  const remote = typeof solver.config.loadNode === "string" ? solver.config.loadNode : undefined;
  const localPython = !remote && typeof solver.config.pythonExecutable === "string" ? solver.config.pythonExecutable : localProbePython();
  const python = typeof solver.config.pythonExecutable === "string" ? solver.config.pythonExecutable : remote ? "python3" : localPython;
  const profile = benchmark.config.measurementMode === "performance" ? undefined : expectRecord(benchmark.config.profiling, "profiling");
  await checkInferenceService(context, { load: { python, ...(remote ? { sshArgs: probeSshArgs(remote) } : {}) }, localPython,
    paths: [solver.config.tokenizerPath, remote && solver.config.tokenizer].filter((path): path is string => typeof path === "string"),
    ...(profile ? { profile } : {}) });
}
