import type { WorkloadBenchmark, PreparedWorkload, Measurement, MeasurementStep } from "../../workload.js";
import { inferenceResult } from "../../result.js";
import { LocalRecordSource } from "../../../../infrastructure/datasets/sources/local/files-source.js";
import { localDatasetConfig } from "../../../shared/benchmarks/local-data.js";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expectNonEmptyString, expectPositiveInteger, expectRecord, rejectUnknown } from "../../../../core/validation/input.js";
import type { EffectiveConfig } from "../../../../core/contracts/config.js";
import type { BenchmarkRunPlan } from "../../../../core/contracts/benchmark.js";
import type { SourceLock, EvaluationUnit } from "../../../../core/contracts/task.js";
import type { ResultSnapshot } from "../../../../core/contracts/result.js";
import type { VerifyResult } from "../../../shared/verdict.js";
import { parseEngineMetrics, parseProfileConfig, serviceProfileMeasurements, type AgentXProfileConfig } from "../shared/service-collections.js";
import { fingerprintConfig } from "../../../../core/results/run-manifest.js";
import { DatasetCache } from "../../../../infrastructure/datasets/cache.js";
import type { DatasetRecordSource } from "../../../../infrastructure/datasets/record-source.js";
import type { ActivityListener } from "../../../../core/contracts/activity.js";
import { withDatasetActivity } from "../../../../infrastructure/datasets/activity.js";
import { HuggingFaceFilesSource } from "../../../../infrastructure/datasets/sources/huggingface/files-source.js";
import { agentXAssets, agentXBridgeDigest } from "../../../../runtimes/agentx/runtime.js";
import { parseAgentXSummary, successfulAgentXWindow, type AgentXMode, type AgentXVariant, type AgentXWorkload } from "./evidence/summary.js";
import { parseTelemetryConfig } from "./evidence/telemetry.js";

import { agentXManagedArgs } from "./native-args.js";
import { nativeArguments } from "../../../../core/validation/native-args.js";

export type AgentXConfig = {
  nativeArgs?: string[];
  nativeConcurrency?: boolean;
  measurementMode?: "performance" | "profiling" | "all";
  profiling?: AgentXProfileConfig;
  engineMetrics?: string[];
  variant: AgentXVariant;
  mode: Exclude<AgentXMode, "smoke">;
  concurrency: number[];
  durationSeconds: number;
  seed: number;
  traceCount?: number;
  cacheDir: string;
  hfToken?: string;
  localPath?: string;
};

export function parseAgentXConfig(value: unknown): AgentXConfig {
  const v = expectRecord(value, "agentx");
  rejectUnknown(v, ["variant", "mode", "concurrency", "durationSeconds", "seed", "traceCount", "cacheDir", "hfToken", "localPath", "engineMetrics", "profiling", "measurementMode", "nativeArgs", "nativeArgsEnabled", "nativeConcurrency"], "agentx");
  const args = v.nativeArgsEnabled === true || v.nativeArgs !== undefined ? nativeArguments(v.nativeArgs ?? [], agentXManagedArgs) : undefined;
  if (v.nativeConcurrency && !args) throw new TypeError("nativeConcurrency requires native AgentX args");
  if (v.variant !== undefined && v.variant !== "256k" && v.variant !== "full") throw new TypeError("agentx.variant must be 256k or full");
  if (v.mode !== undefined && !["standard", "replay"].includes(String(v.mode))) throw new TypeError("agentx.mode must be standard or replay");
  const mode = v.mode === "replay" ? "replay" : "standard";
  const nativeBatchFlag = args?.findIndex(token => token === "--concurrency" || token.startsWith("--concurrency=")) ?? -1;
  const nativeBatch = args && nativeBatchFlag >= 0 ? expectPositiveInteger(Number(args[nativeBatchFlag]!.split("=")[1] ?? args[nativeBatchFlag + 1]), "native --concurrency") : undefined;
  if (v.nativeConcurrency && !nativeBatch && ["profiling","all"].includes(String(v.measurementMode)))
    throw new TypeError("Specify benchmark.concurrency or native --concurrency for a bounded AgentX diagnostic");
  const entries = v.nativeConcurrency && nativeBatch ? [nativeBatch] : v.concurrency ?? [1];
  if (!Array.isArray(entries) || !entries.length) throw new TypeError("agentx.concurrency must be a non-empty array");
  const concurrency = entries.map(n => expectPositiveInteger(n, "agentx.concurrency"));
  if (new Set(concurrency).size !== concurrency.length) throw new TypeError("agentx.concurrency must not contain duplicates");
  if (nativeBatch && !v.nativeConcurrency && concurrency.some(n => n !== nativeBatch)) throw new TypeError("benchmark.concurrency conflicts with native --concurrency");
  const durationSeconds = expectPositiveInteger(v.durationSeconds ?? (mode === "replay" ? 86400 : 3600), "agentx.durationSeconds");
  const seed = v.seed ?? 42;
  if (!Number.isSafeInteger(seed)) throw new TypeError("agentx.seed must be a safe integer");
  if (mode === "standard" && seed !== 42) throw new TypeError("AgentX standard requires seed=42");
  const traceCount = mode === "replay" ? expectPositiveInteger(v.traceCount, "agentx.traceCount") : undefined;
  if (mode !== "replay" && v.traceCount !== undefined) throw new TypeError("agentx.traceCount requires mode=replay");
  if (traceCount !== undefined && concurrency.some(n => n > traceCount)) throw new TypeError("AgentX replay concurrency must not exceed traceCount");
  const measurementMode = v.measurementMode;
  if (measurementMode !== undefined && measurementMode !== "performance" && measurementMode !== "profiling" && measurementMode !== "all")
    throw new TypeError("agentx.measurementMode must be performance, profiling or all");
  const configuredProfile = v.profiling === undefined ? undefined : parseProfileConfig(v.profiling, measurementMode ? "vllm" : undefined);
  const profiling = measurementMode === "performance" ? undefined : configuredProfile;
  if ((measurementMode === "profiling" || measurementMode === "all") && !profiling)
    throw new TypeError("agentx.profiling is required for the selected measurementMode");
  const engineMetrics = v.engineMetrics === undefined ? measurementMode && measurementMode !== "profiling" ?
    (configuredProfile?.provider === "sglang" ? ["sglang:token_usage", "sglang:num_running_reqs", "sglang:num_queue_reqs"] :
      ["vllm:kv_cache_usage_perc", "vllm:num_requests_running", "vllm:num_requests_waiting"]) : undefined : parseEngineMetrics(v.engineMetrics);
  if (profiling && args?.some(token => ["--public-dataset", "--num-dataset-entries", "--num-conversations", "--dataset-sampling-strategy",
    "--request-count", "--trajectory-start-min-ratio", "--trajectory-start-max-ratio", "--warmup-requests-per-lane"].includes(token.split("=")[0]!)))
    throw new TypeError("Native workload controls conflict with the bounded profiling replay; use collect: performance or benchmark.workload.type: replay");
  const profileTrees = profiling?.traceCount;
  if (profileTrees !== undefined && (concurrency.some(n => n > profileTrees) || (traceCount !== undefined && profileTrees > traceCount)))
    throw new TypeError("profiling.traceCount must cover every concurrency and fit the replay selection");
  return { ...localDatasetConfig(v), variant: v.variant === "full" ? "full" : "256k", mode, concurrency, durationSeconds, seed: Number(seed),
    ...(args ? { nativeArgs: args } : {}), ...(v.nativeConcurrency === true ? { nativeConcurrency: true } : {}),
    ...(profiling ? { profiling } : {}), ...(engineMetrics ? { engineMetrics } : {}), ...(measurementMode ? { measurementMode } : {}),
    ...(traceCount === undefined ? {} : { traceCount }),
    cacheDir: expectNonEmptyString(v.cacheDir ?? ".cache/agentx", "agentx.cacheDir"),
    ...(v.hfToken === undefined ? {} : { hfToken: expectNonEmptyString(v.hfToken, "agentx.hfToken") }) };
}

export class AgentXBenchmark implements WorkloadBenchmark {
  readonly validateSourceOnCompletedResume = true;
  private readonly source: DatasetRecordSource;
  private readonly cache: DatasetCache;
  private readonly dataset: string;
  constructor(readonly config: AgentXConfig, private readonly environmentName: string, source?: DatasetRecordSource, network?: import("../../../../core/contracts/network.js").NetworkAccess) {
    this.dataset = `semianalysisai/cc-traces-weka-062126${config.variant === "256k" ? "-256k" : ""}`;
    this.cache = new DatasetCache(config.cacheDir, network);
    const definition = { dataset: this.dataset, revision: "main",
      selections: [{ key: "traces", format: "jsonl" as const, path: "traces.jsonl" }] };
    this.source = source ?? (config.localPath === undefined
      ? new HuggingFaceFilesSource(config.cacheDir, "agentx", definition, config.hfToken ?? process.env.HF_TOKEN, undefined, network)
      : new LocalRecordSource(config.localPath, definition));
  }

  requestedMeasurements(config: EffectiveConfig): string[] {
    const formal = this.config.measurementMode !== "profiling";
    const telemetry = config.components.driver?.config.telemetry === undefined ? {} : parseTelemetryConfig(config.components.driver.config.telemetry, config.hardware);
    const requested = new Set<string>();
    if (formal) requested.add("service/requests");
    if (formal && (this.config.engineMetrics || telemetry.vllm)) requested.add("engine/engine");
    if (formal && telemetry.ascend) requested.add("resource/npu");
    for (const path of serviceProfileMeasurements(this.config.profiling)) requested.add(path);
    return [...requested];
  }

  validateRun(config: EffectiveConfig): void {
    if (config.components.driver?.name !== "agentx-replay" || config.components.verifier !== undefined)
      throw new TypeError("AgentX requires agentx-replay and has no correctness verifier");
    if (!["local", "docker"].includes(config.environment.name) || config.scheduler.name !== "local" ||
      config.scheduler.config.concurrency !== 1) throw new TypeError("AgentX supports local/Docker with local scheduler concurrency=1");
    if (config.components.driver.config.telemetry !== undefined) {
      const ascend = parseTelemetryConfig(config.components.driver.config.telemetry, config.hardware).ascend;
      if (ascend && "mode" in ascend && !["local", "docker"].includes(config.environment.name))
        throw new TypeError("Local Ascend telemetry requires a local Docker host or local environment");
    }
    const minimum = this.config.durationSeconds + 3600 + 300;
    if (config.run.timeoutSeconds < minimum) throw new TypeError(`AgentX run.timeoutSeconds must be at least ${minimum} (includes configuration, warmup and drain)`);
    if (config.run.preparation?.mode === "pipeline") throw new TypeError("AgentX does not support pipeline preparation");
    const model = config.services[expectNonEmptyString(config.components.driver.service, "solver.service")];
    if (!model || model.api !== "openai-completions" || model.endpoint === null)
      throw new TypeError("AgentX requires an OpenAI Chat Completions endpoint");
    if (model.maxTokens !== undefined) throw new TypeError("AgentX output lengths come from traces; remove services maxTokens");
    if (this.config.profiling) {
      if ((config.hardware ?? "npu") !== "npu") throw new TypeError("AgentX Ascend profiling requires hardware=npu");
      if (config.run.sampling || config.run.unitIds || config.run.offset || config.run.maxUnits !== null)
        throw new TypeError("Select ordered profiling points using benchmark.config.concurrency");
      const profile = this.config.profiling.service ? config.services[this.config.profiling.service] : model;
      if (!profile?.endpoint || profile.api !== "openai-completions" || profile.name !== model.name || profile.maxTokens !== undefined)
        throw new TypeError("AgentX profiling requires a Chat Completions service with the same model and trace-controlled output length");
    }
  }

  async resolveSource(previous: SourceLock | null, signal: AbortSignal, activity?: ActivityListener): Promise<SourceLock> {
    return await withDatasetActivity(activity, () => this.source.resolve(previous, signal));
  }

  async *enumerate(_source: SourceLock, signal: AbortSignal): AsyncIterable<EvaluationUnit> {
    for (const concurrency of this.config.concurrency) {
      signal.throwIfAborted();
      const id = this.id(concurrency) + (this.config.measurementMode === "profiling" ? "-profiling" : "");
      yield { id, recordKey: { concurrency }, dimensions: this.config.nativeConcurrency ? null : concurrency };
    }
  }

  async validatePrerequisites(ref: EvaluationUnit, snapshot: () => Promise<ResultSnapshot>): Promise<void> {
    if (!this.config.profiling) return;
    const { records } = await snapshot();
    for (const record of records) {
      const diagnostic = inferenceResult(record)?.steps?.find(step => step.name === "profiling");
      if (!diagnostic && !record.key.unitId.endsWith("-profiling")) continue;
      if (record.errors.some(error => error.code === "CLEANUP_FAILED" || error.code === "CLEANUP_TIMEOUT") ||
          (record.executionStatus === "cancelled" && !diagnostic?.verdict) || record.cleanupStatus === "unconfirmed")
        throw new Error(`Profiling skipped: service cleanup unconfirmed after ${record.key.unitId}; inspect the profiler before running ${ref.id}`);
    }
  }

  evaluateSteps(_task: PreparedWorkload, results: MeasurementStep[]): { verdict: VerifyResult | null; continue: boolean } {
    const last = results.at(-1);
    if (!last?.verdict || !last.measurement) return { verdict: null, continue: false };
    if (last.name === "performance" && !successfulAgentXWindow(parseAgentXSummary(last.measurement.observations)))
      throw new Error("Profiling skipped: missing or failed requests in the formal measurement");
    return { verdict: last.verdict, continue: last.name === "performance" };
  }

  private id(concurrency: number): string { return `agentx-${this.config.variant}-${this.config.mode}-c${concurrency}`; }

  async prepare(ref: EvaluationUnit, source: SourceLock, signal: AbortSignal): Promise<PreparedWorkload> {
    const key = expectRecord(ref.recordKey, "AgentX task key");
    const concurrency = expectPositiveInteger(key.concurrency, "AgentX task concurrency");
    const diagnostic = !!this.config.profiling && ref.id === this.id(concurrency) + "-profiling";
    if (!this.config.concurrency.includes(concurrency) || (!diagnostic && (this.config.measurementMode === "profiling" || ref.id !== this.id(concurrency)))) throw new TypeError("Invalid AgentX point selection");
    const file = source.files.find(file => file.path === "traces.jsonl");
    const metadata = expectRecord(source.metadata, "AgentX source metadata");
    if (!file || source.files.length !== 1 || metadata.dataset !== this.dataset || !/^(?:[a-f0-9]{40}|local:[a-f0-9]{64})$/u.test(source.revision))
      throw new TypeError("Invalid locked AgentX corpus");
    const token = this.config.hfToken ?? process.env.HF_TOKEN;
    const tracePath = this.source instanceof LocalRecordSource
      ? await this.source.files.file(source, "traces.jsonl", signal)
      : (await this.cache.fetch(file.origin, file.sha256, signal, token ? { Authorization: `Bearer ${token}` } : undefined)).path;
    const base: AgentXWorkload = { schemaVersion: 1, kind: "agentx", variant: this.config.variant, mode: this.config.mode,
      ...(this.config.nativeArgs ? { nativeArgs: this.config.nativeArgs } : {}), ...(this.config.nativeConcurrency ? { nativeConcurrency: true } : {}),
      concurrency, durationSeconds: this.config.durationSeconds, seed: this.config.seed, dataset: this.dataset,
      loader: `semianalysis_cc_traces_weka_062126${this.config.variant === "256k" ? "_256k" : ""}`,
      revision: source.revision, sha256: file.sha256, tracePath: "input/traces.jsonl",
      ...(this.config.traceCount === undefined ? {} : { traceCount: this.config.traceCount }) };
    const formal: AgentXWorkload = this.config.profiling || this.config.engineMetrics ? { ...base,
      collection: { type: "performance", ...(this.config.measurementMode ? { sampleWindow: true } : {}),
        ...(this.config.engineMetrics ? { engineMetrics: this.config.engineMetrics } : {}) } } : base;
    const environment: PreparedWorkload["environment"] = { workdir: ".", image: null, initialFiles: [{ source: tracePath, target: base.tracePath }],
      runtime: [], ...(this.environmentName === "docker" ? { network: "host", build: { context: agentXAssets,
        dockerfile: "Dockerfile", sourceHash: await agentXBridgeDigest(signal) } } : {}) };
    const taskFor = (payload: AgentXWorkload): PreparedWorkload => {
      return { id: ref.id, workload: { id: ref.id, label: `AgentX ${payload.variant} ${payload.mode}: ${concurrency} concurrent session trees`, payload },
        verification: payload, environment,
        artifactDirectory: { name: payload.collection?.type ?? "performance",
          requiredFiles: ["harness.log", ...(payload.mode === "replay" ? ["replay-coverage.json"] : [])] } };
    };
    const performance = taskFor(formal);
    if (!this.config.profiling) return performance;
    const diagnosticArgs = base.nativeArgs?.filter((token, index, tokens) =>
      token !== "--concurrency" && !token.startsWith("--concurrency=") && tokens[index - 1] !== "--concurrency");
    const { nativeConcurrency: _nativeConcurrency, ...diagnosticBase } = base;
    const profiling = taskFor({ ...diagnosticBase, ...(diagnosticArgs ? { nativeArgs: diagnosticArgs } : {}), mode: "replay", traceCount: this.config.profiling.traceCount ?? concurrency,
      collection: { type: "profiling", profiling: this.config.profiling } });
    if (diagnostic) return profiling;
    return { ...performance, steps: [{ name: "performance", task: performance }, { name: "profiling", task: profiling }] };
  }

  async planRun(refs: EvaluationUnit[], source: SourceLock, signal: AbortSignal, activity?: ActivityListener): Promise<BenchmarkRunPlan<PreparedWorkload>> {
    await mkdir(join(this.config.cacheDir, "objects"), { recursive: true });
    const tasks: PreparedWorkload[] = [];
    for (const ref of refs) {
      activity?.({ message: `Planning task ${tasks.length + 1}/${refs.length} ${ref.id}` });
      tasks.push(await withDatasetActivity(activity, () => this.prepare(ref, source, signal)));
      activity?.({ lines: [`Planning completed ${tasks.length}/${refs.length}`] });
    }
    return { units: tasks, preparation: { defaultTimeoutSeconds: 3600 }, policy: { version: "agentx-1.0.7-preparation-v3", source: "agentx profile" } };
  }

  async verifyMeasurement(task: PreparedWorkload, result: Measurement, signal: AbortSignal): Promise<VerifyResult> {
    signal.throwIfAborted();
    const summary = parseAgentXSummary(result.observations);
    if (fingerprintConfig(summary.workload) !== fingerprintConfig(task.verification))
      throw new TypeError("AgentX observations differ from the locked measurement point");
    const collection = summary.workload.collection;
    if ((collection?.type === "profiling" && !summary.deviceProfile) ||
        (collection?.type === "performance" && collection.engineMetrics && !summary.engine))
      throw new TypeError("Missing requested AgentX collection");
    return { passed: null, details: { measurement: "agentx", comparable: summary.comparable,
      upstreamSubmissionValid: summary.upstreamSubmissionValid, incomparableReasons: summary.incomparableReasons } };
  }
}
