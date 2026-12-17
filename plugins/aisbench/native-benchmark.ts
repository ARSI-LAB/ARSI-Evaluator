import { inferenceResult } from "arsi-evaluator";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { fingerprintConfig, serviceProfileMeasurements } from "arsi-evaluator";
import type { MeasurementStep, WorkloadBenchmark, EffectiveConfig, PluginFactoryContext, PreparedWorkload, ResultSnapshot, Measurement, SourceLock, EvaluationUnit } from "arsi-evaluator";
import { validateAisbenchRun, validateAisbenchService } from "./benchmark.js";
import { concurrencyPoints, type NativeConfig } from "./native-config.js";
import { bundleDigest } from "./ssh/bundle.js";
import { expectNonEmptyString, expectRecord } from "./validation.js";

export async function nativeFiles(config: NativeConfig, runtime: PluginFactoryContext, signal: AbortSignal) {
  if (!config.configFile) return [];
  const root = await realpath(runtime.configDirectory);
  const result = [];
  for (const path of [config.configFile, ...config.files ?? []]) {
    const file = await realpath(runtime.resolvePath(path));
    const location = relative(root, file);
    if (location === ".." || location.startsWith(".." + sep) || isAbsolute(location)) throw new TypeError("AISBench config files must be inside the experiment directory");
    const bytes = await readFile(file, { signal });
    result.push({ path, sha256: createHash("sha256").update(bytes).digest("hex"), data: bytes.toString("base64") });
  }
  return result;
}

export class NativeBenchmark implements WorkloadBenchmark {
  readonly validateSourceOnCompletedResume = true;
  constructor(readonly config: NativeConfig, private readonly runtime: PluginFactoryContext) {}

  private get dataOnly(): boolean {
    return this.config.multimodalAction === "prepare" || this.config.multimodalAction === "validate";
  }

  requestedMeasurements(): string[] {
    if (this.config.measurementMode) return [
      ...(this.config.measurementMode !== "profiling" ? ["service/requests", "engine/engine"] : []),
      ...serviceProfileMeasurements(this.config.serviceProfiler)];
    return ["service/requests", ...(this.config.engineMetrics ? ["engine/engine"] : [])];
  }

  async validatePrerequisites(ref: EvaluationUnit, snapshot: () => Promise<ResultSnapshot>): Promise<void> {
    if (!this.config.serviceProfiler) return;
    for (const record of (await snapshot()).records) {
      if (record.errors.some(e => e.message.includes("stop_profile unconfirmed")) ||
          inferenceResult(record)?.steps?.some(step => step.errors.some(e => e.message.includes("stop_profile unconfirmed"))) ||
          record.cleanupStatus === "unconfirmed") throw new Error("Cannot run next point: stop_profile unconfirmed");
      const observations = inferenceResult(record)?.measurement?.observations;
      if (!observations || typeof observations !== "object" || Array.isArray(observations) || !Array.isArray(observations.collections)) continue;
      for (const collection of observations.collections) {
        const profile = expectRecord(collection, "AISBench collection").profiling;
        if (profile && String(expectRecord(profile, "AISBench profile").error).includes("stop_profile unconfirmed"))
          throw new Error(`Cannot start ${ref.id}: stop_profile unconfirmed after ${record.key.unitId}`);
      }
    }
  }

  validateRun(config: EffectiveConfig): void {
    validateAisbenchRun(config, !this.dataOnly);
    if (this.config.serviceProfiler && config.hardware === "gpu") throw new TypeError("Service profiling requires an Ascend target");
    if (this.config.serviceProfiler && (config.run.sampling || config.run.offset || config.run.unitIds || config.run.maxUnits !== null))
      throw new TypeError("Select ordered profiling points with benchmark.concurrency");
    const profileService = this.config.serviceProfiler?.service;
    if (profileService) {
      validateAisbenchService(config, profileService);
      const model = config.services[expectNonEmptyString(config.components.driver.service, "solver.service")];
      if (config.services[profileService]?.name !== model?.name || config.services[profileService]?.endpoint !== model?.endpoint)
        throw new TypeError("AISBench performance and profiling services must identify the same model and endpoint");
    }
    if (this.config.syntheticWorkload?.dataset === "gsm8k" && !expectRecord(config.components.driver.config.remote, "remote").aisbenchWorkPath)
      throw new TypeError("GSM8K prompt generation requires target.load.aisbench.aisbenchWorkPath");
    if ((this.config.multimodalGeneration || this.config.syntheticText) && !config.components.driver.config.tokenizerPath)
      throw new TypeError("Generated workloads require target.load.tokenizer on the benchmark host");
    if (!this.config.syntheticText && Array.isArray(config.components.driver.config.podInfo) && config.components.driver.config.podInfo.length)
      throw new TypeError("podInfo belongs to the standard prefix-cache workload");
  }

  async resolveSource(previous: SourceLock | null, signal: AbortSignal): Promise<SourceLock> {
    signal.throwIfAborted();
    const files = (await nativeFiles(this.config, this.runtime, signal)).map(({ path, sha256 }) => ({ path, sha256, origin: "experiment" }));
    const source = { source: "aisbench:native", revision: "2", files, metadata: { bundleDigest: await bundleDigest(), configDigest: fingerprintConfig(this.config) } };
    if (previous && fingerprintConfig(previous) !== fingerprintConfig(source)) throw new TypeError("Native AISBench source or configuration changed");
    return source;
  }

  private *points(source: SourceLock) {
    const id = `aisbench-native-${fingerprintConfig(source).slice(-16)}`;
    const recordKey = fingerprintConfig(this.config);
    if (this.dataOnly) {
      yield { ref: { id, recordKey }, native: this.config };
      return;
    }
    for (const { batch, native } of concurrencyPoints(this.config)) {
      const measurementConcurrency = batch ?? (!native.measurementMode && native.engineMetrics ? 1 : null);
      yield { ref: { id: batch === null ? id : id + "-c" + batch, recordKey, dimensions: measurementConcurrency }, native };
    }
  }

  async *enumerate(source: SourceLock, signal: AbortSignal): AsyncIterable<EvaluationUnit> {
    signal.throwIfAborted();
    for (const point of this.points(source)) yield point.ref;
  }

  async prepare(ref: EvaluationUnit, source: SourceLock, signal: AbortSignal): Promise<PreparedWorkload> {
    await this.resolveSource(source, signal);
    const point = Array.from(this.points(source)).find(p => ref.id === p.ref.id);
    if (!point || ref.recordKey !== point.ref.recordKey) throw new TypeError("Invalid native AISBench task selection");
    const shareGenerated = this.config.multimodalGeneration && !this.dataOnly &&
      (new Set(this.config.concurrency).size > 1 || !!this.config.serviceProfiler);
    const payload = { kind: "aisbench-native", schemaVersion: 1, native: point.native, files: source.files,
      ...(shareGenerated ? { sharedGenerationCount: Math.max(...this.config.dataCount!) } : {}),
      bundleDigest: expectNonEmptyString(expectRecord(source.metadata, "source metadata").bundleDigest, "bundleDigest") };
    const taskFor = (phase?: "performance" | "profiling"): PreparedWorkload => {
      const input = phase ? { ...payload, phase } : payload;
      return { id: ref.id, workload: { id: ref.id, label: "AISBench native measurement", payload: input }, verification: fingerprintConfig(input),
        environment: { workdir: ".", image: null, initialFiles: [], runtime: [] },
        ...(phase ? { artifactDirectory: { name: phase, source: "driver", requiredFiles: ["collection.json"] } } : {}) };
    };
    if (!this.config.measurementMode) return taskFor();
    if (this.config.measurementMode !== "all") return taskFor(this.config.measurementMode);
    const formal = taskFor("performance");
    return { ...formal, steps: [{ name: "performance", task: formal }, { name: "profiling", task: taskFor("profiling") }] };
  }

  evaluateSteps(_task: PreparedWorkload, steps: MeasurementStep[]) {
    const step = steps.at(-1);
    if (!step?.verdict || !step.measurement) return { verdict: null, continue: false };
    const data = expectRecord(step.measurement.observations, "AISBench evidence");
    if (step.name === "performance" && (!Array.isArray(data.groups) || !data.groups.length || data.groups.some(g => expectRecord(g, "group").status !== "measured")))
      throw new Error("Profiling skipped: incomplete formal load");
    return { verdict: step.verdict, continue: step.name === "performance" };
  }

  async verifyMeasurement(task: PreparedWorkload, result: Measurement, signal: AbortSignal) {
    signal.throwIfAborted();
    const evidence = expectRecord(result.observations, "native AISBench observations");
    if (evidence.kind !== "aisbench-native" || evidence.schemaVersion !== 1 || evidence.taskDigest !== task.verification || !Array.isArray(evidence.groups))
      throw new TypeError("Native AISBench observations differ from the selected task");
    if (evidence.phase === "performance" && !evidence.groups.length)
      throw new TypeError("AISBench completed without any request measurements");
    if (evidence.phase === "profiling" && (evidence.groups.length || !Array.isArray(evidence.collections) || !evidence.collections.length))
      throw new TypeError("Missing AISBench diagnostic evidence");
    return { passed: null, details: { measurement: "aisbench-native", groups: evidence.groups.length } };
  }
}
