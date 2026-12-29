import type { WorkloadBenchmark, PreparedWorkload, Measurement, MeasurementStep } from "../../workload.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expectNonEmptyString, expectPositiveInteger, expectRecord } from "../../../../core/validation/input.js";
import { currentBudget, parseBudgetVersion } from "./budgets.js";
import { fastpathEvidence } from "./counters.js";
import { prepareDataset, type DatasetRuntime } from "./dataset.js";
import type { ActivityListener } from "../../../../core/contracts/activity.js";
import type { EffectiveConfig } from "../../../../core/contracts/config.js";
import type { ResultSnapshot } from "../../../../core/contracts/result.js";
import type { VerifyResult } from "../../../shared/verdict.js";
import type { SourceLock, EvaluationUnit } from "../../../../core/contracts/task.js";
import { VerificationError } from "../../../../core/errors/verification-error.js";
import { serviceProfileMeasurements } from "../shared/service-collections.js";
import { fingerprintConfig } from "../../../../core/results/run-manifest.js";
import { performanceClient, type RecommendationConfig } from "./config.js";
import { lockedPoint, summarizeSamples } from "./evidence.js";

export class RecommendationBenchmark implements WorkloadBenchmark {
  readonly validateSourceOnCompletedResume = true;
  constructor(private readonly config: RecommendationConfig, private readonly resolvePath: (path: string) => string) {}

  private get reuseClient() {
    const { protocol, measurementMode, inputs, concurrencyLevels } = this.config;
    return protocol === undefined && measurementMode === "performance" && inputs.length * concurrencyLevels.length > 1;
  }

  get resources() { return this.reuseClient ? [performanceClient] : []; }

  private dataset: DatasetRuntime = { python: process.platform === "win32" ? "python" : "python3", tokenizerPath: null, tolerance: 0, directory: "" };

  validateRun(run: EffectiveConfig) {
    if (!run.components.driver) throw new TypeError("Missing recommendation driver");
    const solver = run.components.driver.config;
    if (this.config.protocol && !solver.tokenizerPath) throw new TypeError("vLLM-GR requires target.load.tokenizer for SID and length validation");
    if (this.config.generator && !solver.tokenizerPath) throw new TypeError("generated data requires benchmark.solver.config.tokenizerPath");
    this.dataset = { python: expectNonEmptyString(solver.pythonExecutable ?? "python3", "pythonExecutable"),
      tolerance: solver.lengthToleranceTokens === undefined || solver.lengthToleranceTokens === 0 ? 0 :
        expectPositiveInteger(solver.lengthToleranceTokens, "lengthToleranceTokens"),
      tokenizerPath: solver.tokenizerPath === undefined ? null : this.resolvePath(expectNonEmptyString(solver.tokenizerPath, "tokenizerPath")),
      directory: join(this.resolvePath(run.output.directory), "datasets") };
    if (run.components.driver.name !== (this.config.protocol ? "vllm-gr" : "sglang-gr") || run.components.verifier || run.environment.name !== "local" ||
      run.scheduler.name !== "local" || run.scheduler.config.concurrency !== 1)
      throw new TypeError("recommendation requires its configured GR solver, local execution, scheduler concurrency=1 and no verifier");
    if (this.config.scenario === "north-star" && (run.run.sampling?.strategy === "random" || run.run.unitIds !== null ||
      (run.run.offset ?? 0) > 0 || (run.run.maxUnits !== null && run.run.maxUnits < 5)))
      throw new TypeError("north-star requires all five lengths in order; use custom for partial measurements");
    if (run.run.preparation?.mode === "pipeline") throw new TypeError("Recommendation requires ordered batch preparation");
    if (this.config.profiling && (run.hardware ?? "npu") !== "npu") throw new TypeError("GR profiling requires NPU hardware");
    const endpoint = run.services[expectNonEmptyString(run.components.driver.service, "solver service")]?.endpoint;
    if (!endpoint) throw new TypeError("sglang-gr requires a service root URL");
    const url = new URL(endpoint);
    if (!["http:", "https:"].includes(url.protocol) || url.pathname !== "/" || url.search || url.hash || url.username || url.password)
      throw new TypeError("sglang-gr requires an HTTP(S) service root URL");
  }

  requestedMeasurements(config: EffectiveConfig) {
    return [...new Set([...(this.config.measurementMode === "profiling" ? [] : ["service/requests", "engine/engine", "recommendation/performance"]),
      ...(config.components.driver?.config.telemetry && this.config.measurementMode !== "profiling" ? ["resource/npu"] : []),
      ...(this.config.profiling ? ["recommendation/profiling", ...serviceProfileMeasurements(this.config.profiling)] : [])])];
  }

  private files(source: SourceLock) {
    const manifest = expectRecord(source.metadata, "recommendation source").generatedManifestSha256;
    if (this.config.generator && (typeof manifest !== "string" || !/^[0-9a-f]{64}$/u.test(manifest))) throw new Error("Missing generated dataset digest");
    return [{ path: "prefix1.json", source: this.resolvePath(this.config.prefix1File) },
      { path: "prefix2.json", source: this.resolvePath(this.config.prefix2File) },
      ...this.config.inputs.map(input => ({ path: `prompts-${input.length}.json`, source: typeof manifest === "string" ? join(this.dataset.directory, manifest, input.file) : this.resolvePath(input.file) }))];
  }

  async resolveSource(previous: SourceLock | null, signal: AbortSignal, activity?: ActivityListener): Promise<SourceLock> {
    const { files, manifestSha256 } = await prepareDataset(this.config, this.dataset, this.resolvePath, signal);
    if (manifestSha256) activity?.({ lines: ["Generated dataset: " + join(this.dataset.directory, manifestSha256, "dataset.json")] });
    const { scenario, tag, beamWidth, decodeSteps, concurrency, requests, warmup, comparison } = this.config;
    const oldMeta = previous ? expectRecord(previous.metadata, "saved recommendation source") : null;
    const budgetVersion = scenario === "north-star" ? this.config.budgetVersion ??
      (oldMeta ? parseBudgetVersion(oldMeta.budgetVersion) : currentBudget) : undefined;
    let table;
    if (this.config.constraintManifest) {
      const raw = await readFile(this.resolvePath(this.config.constraintManifest), { encoding: "utf8", signal });
      const manifest = expectRecord(JSON.parse(raw), "vLLM-GR constraint manifest");
      for (const key of ["prefix1", "prefix2"]) {
        if (files.find(file => file.path === key + ".json")?.sha256 !== manifest[key + "Sha256"])
          throw new Error("vLLM-GR constraint manifest differs from " + key + ".json");
      }
      const digests = expectRecord(manifest.digests, "constraint table digests");
      const sha256 = expectNonEmptyString(manifest.tableSha256, "tableSha256");
      const artifact = expectNonEmptyString(digests.artifact, "artifact digest");
      const tokenizer = expectNonEmptyString(digests.tokenizer, "tokenizer digest");
      if (!/^[0-9a-f]{64}$/u.test(sha256) || ![artifact, tokenizer].every(d => /^sha256:[0-9a-f]{64}$/u.test(d)))
        throw new TypeError("Invalid vLLM-GR table or tokenizer digest");
      table = { sha256, artifact, tokenizer };
    }
    const lock = { source: "recommendation:local", revision: fingerprintConfig(files), files,
      metadata: { ...(table && { constraintTable: table }), ...(this.config.protocol && { protocol: this.config.protocol }), ...(budgetVersion && { budgetVersion }), ...(manifestSha256 && { generatedManifestSha256: manifestSha256 }), concurrencyLevels: this.config.concurrencyLevels, measurementMode: this.config.measurementMode, scenario, tag, beamWidth, decodeSteps, concurrency, requests, warmup, comparison: comparison ?? null } };
    if (previous && fingerprintConfig(previous) !== fingerprintConfig(lock)) throw new Error("Recommendation source or workload changed since the run was created");
    return lock;
  }

  async *enumerate(_source: SourceLock, signal: AbortSignal): AsyncIterable<EvaluationUnit> {
    for (const concurrency of this.config.concurrencyLevels) {
      for (const { length } of this.config.inputs) {
        signal.throwIfAborted();
        yield { id: `recommendation-L${length}-c${concurrency}`, recordKey: { length, concurrency },
          dimensions: { concurrency, inputLength: length } };
      }
    }
  }

  async validatePrerequisites(_ref: EvaluationUnit, snapshot: () => Promise<ResultSnapshot>) {
    if (!this.config.profiling) return;
    const { records } = await snapshot();
    for (const record of records) {
      if (record.errors.some(error => error.code === "CLEANUP_FAILED" || error.code === "CLEANUP_TIMEOUT") ||
          record.cleanupStatus === "unconfirmed" || record.executionStatus === "cancelled")
        throw new Error("Service profiler cleanup unconfirmed after " + record.key.unitId);
    }
  }

  evaluateSteps(task: PreparedWorkload, steps: MeasurementStep[]) {
    const last = steps.at(-1);
    const point = expectRecord(task.verification, "GR point");
    if (last?.name === "performance" && this.config.tag === "fast" && (this.config.scenario === "custom" || point.length === 128)) {
      const obs = expectRecord(last.measurement?.observations, "performance evidence");
      if (fastpathEvidence(obs.counters, obs.resetOk === true).fastpathStatus !== "hit")
        throw new Error("Profiling skipped: fast path unverified for L=" + point.length);
    }
    return { verdict: last?.verdict ?? null, continue: last?.name === "performance" && !!last.verdict && !last.errors.length };
  }

  async prepare(ref: EvaluationUnit, source: SourceLock, signal: AbortSignal): Promise<PreparedWorkload> {
    signal.throwIfAborted();
    const key = expectRecord(ref.recordKey, "GR point");
    const length = expectPositiveInteger(key.length, "length");
    const concurrency = expectPositiveInteger(key.concurrency, "concurrency");
    if (!this.config.inputs.some(input => input.length === length) || !this.config.concurrencyLevels.includes(concurrency) ||
        ref.id !== `recommendation-L${length}-c${concurrency}`) throw new TypeError("Invalid recommendation point");
    const files = this.files(source).filter(file => ["prefix1.json", "prefix2.json", `prompts-${length}.json`].includes(file.path));
    const workload = lockedPoint(source, length, concurrency);
    const paths = Object.fromEntries(files.map(file => [file.path, file.source]));
    const taskFor = (phase: "performance" | "profiling"): PreparedWorkload => ({
      id: ref.id, workload: { id: ref.id, label: "Recommendation at L=" + length + ", concurrency " + concurrency,
        payload: { workload, files: paths, collection: phase,
          ...(this.reuseClient && { reuseClient: true }), ...(phase === "profiling" && this.config.profiling
          ? { profiling: this.config.profiling } : { engineMetrics: this.config.engineMetrics }) } },
      verification: workload, environment: { workdir: ".", image: null, runtime: [], initialFiles: [] },
      artifactDirectory: { name: phase, source: "driver", requiredFiles: ["session.jsonl"] },
    });
    if (this.config.measurementMode !== "all") return taskFor(this.config.measurementMode);
    const formal = taskFor("performance");
    return { ...formal, steps: [{ name: "performance", task: formal }, { name: "profiling", task: taskFor("profiling") }] };
  }

  async verifyMeasurement(task: PreparedWorkload, result: Measurement, signal: AbortSignal): Promise<VerifyResult> {
    signal.throwIfAborted();
    const observations = result.observations;
    if (!observations || typeof observations !== "object" || Array.isArray(observations) ||
      fingerprintConfig(observations.workload ?? null) !== fingerprintConfig(task.verification))
      throw new VerificationError("Recommendation evidence differs from prepared task", {});
    if (task.artifactDirectory?.name === "profiling") {
      const profile = observations.profile;
      if (!profile || typeof profile !== "object" || Array.isArray(profile))
        throw new VerificationError("Missing diagnostic evidence", {});
      if (profile.deviceEvidence !== true)
        throw new VerificationError("No complete NPU device evidence in the diagnostic window", { status: profile.status ?? null });
      return { passed: null, details: { measurement: "profiling" } };
    }
    const summary = summarizeSamples(observations, this.config);
    if (!this.config.protocol && this.config.scenario === "north-star" && observations.counters == null)
      throw new VerificationError("North Star requires a GR counter snapshot", summary);
    if (!summary.valid) throw new VerificationError("Incomplete recommendation measurement; see per-request observations", summary);
    return { passed: null, details: { measurement: "recommendation", successfulRequests: summary.successfulRequests } };
  }
}
