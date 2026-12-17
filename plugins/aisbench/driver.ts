import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, appendFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { setTimeout } from "node:timers/promises";
import { operationResources, type RecoveryRecord, EvaluatorError, TrajectoryWriter, bindService, bindComponentService, captureServiceProfile, validateServiceEvidence, fingerprintConfig, redactDiagnostic, redactEvidence } from "arsi-evaluator";
import type { JsonValue, WorkloadDriver, AttemptContext, EnvironmentSession, Workload, Measurement, PluginFactoryContext } from "arsi-evaluator";
import { expectNonEmptyString, expectPositiveInteger, expectRecord } from "./validation.js";
import { AisbenchRemoteClient, aisbenchBaseUrl } from "./ssh/client.js";
import { parseCsv } from "./ssh/csv.js";
import { parseWorkload, sglangEngineMetrics, type AisbenchSshConfig } from "./config.js";
import { bundleDigest } from "./ssh/bundle.js";
import { normalizedMetrics, parseAisbenchSummary, parseGeneratorIdentity } from "./evidence.js";

import { nativeFiles } from "./native-benchmark.js";
import { diagnosticRequestCount, diagnosticWindow, nativeBatchSize, parseNativeConfig, type NativeConfig } from "./native-config.js";
import { readNativeGroups, readServiceCollections } from "./native-results.js";

type SharedInput = { manifest?: string; release?(signal: AbortSignal): Promise<void> };
export class AisbenchSshDriver implements WorkloadDriver {
  readonly trajectory = "atif";
  constructor(private readonly config: AisbenchSshConfig, private readonly runtime: PluginFactoryContext) {}
  private async syntheticGroups(root: string, workload: ReturnType<typeof parseWorkload>, model: string, digest: string) {
    const rows = parseCsv(await readFile(join(root, "aisbench_result.csv"), "utf8"));
    const summary = parseAisbenchSummary({ kind: "aisbench", schemaVersion: 1, bundleDigest: digest,
      aisbenchVersion: this.config.remote.aisbenchVersion, workload, rows });
    const totals: Record<string, JsonValue> = Object.fromEntries(Object.entries(summary.rows.at(-1)!).map(([key, total]) => [key, { total }]));
    const datasets = { gsm8k: "gsm8k-completions", synthetic: "synthetic-text" };
    return [{ model, dataset: datasets[workload.dataset ?? "gsm8k"], concurrency: workload.concurrency, status: "measured", file: "aisbench_result.csv", totals, statistics: summary.rows, workload, metrics: normalizedMetrics(summary) }];
  }
  async recoverResource(record: RecoveryRecord, signal: AbortSignal) {
    if (record.provider !== "aisbench-job") return "unhandled" as const;
    const { runId, unitId, attemptId } = record.owner;
    if (record.ownership !== "operation" || !["", "performance", "profiling", "warmup"].some(phase =>
      fingerprintConfig([runId, unitId, ...(phase ? [phase, attemptId] : [])]) === record.operationId)) return "unknown" as const;
    const client = await AisbenchRemoteClient.connect(this.config, await bundleDigest(), signal);
    const path = posix.join(client.config.remote.workRoot, "jobs", record.operationId);
    const fingerprint = record.targetDigest;
    const status = await client.status(path, fingerprint, 0, signal);
    if (status.state === "running")
      await client.call("cancel", path, fingerprint, { restartToken: attemptId }, signal);
    const final = await client.status(path, fingerprint, 0, signal);
    return final.phase !== "supervisor-lost" && ["completed", "failed", "cancelled"].includes(final.state)
      ? "confirmed" as const : "unknown" as const;
  }
  requirements() { return []; }
  async provenance() { return { bundleDigest: await bundleDigest(), aisbenchVersion: this.config.remote.aisbenchVersion }; }
  async runWorkload(input: Workload, _session: EnvironmentSession, context: AttemptContext): Promise<Measurement> {
    await mkdir(context.paths.execution, { recursive: true });
    const trajectory = new TrajectoryWriter(join(context.paths.execution, "trajectory.json"), context.key);
    const secrets = Object.values(this.runtime.services).map(service => service.auth.value);
    try {
      await trajectory.append("start", { solver: "aisbench-ssh", prompt: redactDiagnostic(input.label, secrets) });
      const payload = input.payload;
      const phase = payload && typeof payload === "object" && !Array.isArray(payload) ? payload.phase : undefined;
      let shared: SharedInput | undefined;
      if (payload && typeof payload === "object" && !Array.isArray(payload) && payload.sharedGenerationCount !== undefined) {
        if (!context.resources) throw new Error("Shared inputs require a run resource scope");
        shared = (await context.resources.acquire<SharedInput>({
          key: "aisbench-input", scope: "run", ownership: "owned", create: async () => ({}),
          cleanup: { async release(input, { signal }) { await input.release?.(signal); } },
        })).value;
      }
      const window = { ...context, shared };
      let result: Measurement;
      if (phase === "performance" || phase === "profiling") {
        try {
          result = await this.collectPhase(input, window, trajectory, phase, parseNativeConfig(expectRecord(payload, "AISBench payload").native));
        } catch (cause) {
          const message = redactDiagnostic(cause instanceof Error ? cause.message : "AISBench collection failed", Object.values(this.runtime.services).map(service => service.auth.value));
          const outputs = join(context.paths.root, phase, "outputs");
          await mkdir(outputs, { recursive: true });
          await writeFile(join(outputs, "collection.json"), JSON.stringify({ phase, status: "failed", error: message }) + "\n");
          throw cause;
        }
      } else result = await this.measure(input, window, trajectory);
      await trajectory.append("usage", result.usage);
      await trajectory.append("end", { status: "completed", finalText: result.summary,
        ...(result.observations !== undefined && { measurement: redactEvidence(result.observations, secrets) }) });
      return result;
    } catch (error) {
      await trajectory.append("error", { message: redactDiagnostic(error instanceof Error ? error.message : String(error), secrets) });
      throw error;
    } finally { await trajectory.close(); }
  }

  private async collectPhase(input: Workload, context: AttemptContext & { shared: SharedInput | undefined }, trajectory: TrajectoryWriter, phase: "performance" | "profiling", native: NativeConfig): Promise<Measurement> {
    const directory = join(context.paths.root, phase);
    await mkdir(join(directory, "outputs"), { recursive: true });
    let result: Measurement;
    if (phase === "performance") {
      result = await this.measure(input, context, trajectory, phase);
    } else {
      const profile = native.serviceProfiler;
      if (!profile) throw new Error("Missing service profiler configuration");
      const binding = profile.service ? bindService(this.runtime, profile.service) : bindComponentService(this.runtime);
      const batch = native.concurrency?.[0] ?? nativeBatchSize(native.nativeArgs ?? []) ?? 1;
      const count = diagnosticRequestCount(native);
      const runWindow = async (kind: "profiling" | "warmup", requests: number, finished?: () => void) => {
        const window = await this.measure(input, context, trajectory, kind, requests, finished);
        const evidence = expectRecord(window.observations, "AISBench diagnostic evidence");
        if (!Array.isArray(evidence.groups) || !evidence.groups.length ||
            evidence.groups.some(group => expectRecord(group, "AISBench window").status !== "measured"))
          throw new Error("Incomplete AISBench " + kind + " load");
        return window;
      };
      // Stop recorders as soon as the remote process exits. SSH downloads can take longer than the load itself.
      const terminal = Promise.withResolvers<void>();
      let diagnostics: Promise<Measurement> | undefined;
      const captured = await captureServiceProfile({ resources: context.resources, ...profile, key: binding.auth.value,
        endpoint: expectNonEmptyString(binding.model.endpoint, "profiling service endpoint"), directory: profile.traceDirectory,
        destination: join(directory, "trace"), signal: context.signal },
        async () => {
          diagnostics = runWindow("profiling", count, terminal.resolve);
          await Promise.race([terminal.promise, diagnostics]);
        }, async () => { await runWindow("warmup", 1); }).finally(async () => { await diagnostics?.catch(() => {}); });
      if (!diagnostics) throw new Error("AISBench diagnostic window did not start");
      const measurement = await diagnostics;
      const evidence = measurement.observations;
      if (!evidence || typeof evidence !== "object" || Array.isArray(evidence) || !Array.isArray(evidence.groups))
        throw new TypeError("Invalid AISBench diagnostic evidence");
      const profileEvidence = validateServiceEvidence(captured.profile, "profiling");
      const datasets = evidence.groups.map(group => String(expectRecord(group, "AISBench group").dataset));
      const collections = [{ dataset: datasets.join(", "), concurrency: batch,
        profiling: profileEvidence }];
      result = { ...measurement, summary: "AISBench diagnostic collection completed",
        observations: { ...evidence, phase, groups: [], collections } };
    }
    await writeFile(join(directory, "outputs", "collection.json"), JSON.stringify({ phase, task: input.id, status: "completed" }) + "\n");
    return result;
  }

  private async measure(input: Workload, context: AttemptContext & { shared: SharedInput | undefined }, trajectory: TrajectoryWriter, phase?: "performance" | "profiling" | "warmup", count?: number, finished?: () => void): Promise<Measurement> {
    const payload = input.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new TypeError("Invalid AISBench payload");
    const digest = await bundleDigest();
    if (payload.kind !== "aisbench" || payload.schemaVersion !== 2 || payload.bundleDigest !== digest) throw new TypeError("Invalid AISBench task bundle");
    let native = parseNativeConfig(payload.native);
    if (count !== undefined) native = diagnosticWindow(native, count);
    const workload = native?.syntheticWorkload ? parseWorkload({ ...native.syntheticWorkload,
      concurrency: native.concurrency?.[0] ?? 1, dataCount: native.dataCount?.[0] ?? native.syntheticWorkload.dataCount,
      ...(count !== undefined && native.syntheticWorkload.warmups !== undefined ? { warmups: 0 } : {}) }) : undefined;
    const uploads = await nativeFiles(native, this.runtime, context.signal);
    const corpus = workload?.dataset ?? "gsm8k";
    if (fingerprintConfig(uploads.map(({ path, sha256 }) => ({ path, sha256, origin: "experiment" }))) !== fingerprintConfig(payload.files ?? null))
      throw new TypeError("Native AISBench configuration files changed after task preparation");
    const action = native?.multimodalAction;
    const dataOnly = action === "prepare" || action === "validate";
    const diagnostic = phase === "profiling" || phase === "warmup";
    const service = dataOnly ? undefined : diagnostic && native?.serviceProfiler?.service
      ? bindService(this.runtime, native.serviceProfiler.service) : bindComponentService(this.runtime);
    const apiKey = service?.auth.value ?? "";
    const secrets = [apiKey].filter(Boolean);
    const client = await AisbenchRemoteClient.connect(this.config, digest, context.signal);
    const identity = createHash("sha256").update(JSON.stringify([context.key.runId, context.key.unitId, ...(phase ? [phase, context.key.attemptId] : [])])).digest("hex");
    const jobDir = posix.join(client.config.remote.workRoot, "jobs", identity);
    const workingDirectory = this.config.remote.workingDirectory ?? this.config.remote.aisbenchWorkPath;
    const sharedCount = payload.sharedGenerationCount === undefined ? undefined : expectPositiveInteger(payload.sharedGenerationCount, "sharedGenerationCount");
    let command = native;
    if (native?.multimodalGeneration?.outputDirectory === ".evaluator-prepared") native.multimodalGeneration.outputDirectory = posix.join(client.config.remote.workRoot, "prepared", identity);
    const shared = context.shared;
    const sharedManifest = shared?.manifest;
    if (native?.multimodalGeneration && sharedCount) {
      const { multimodalGeneration, ...rest } = native;
      command = sharedManifest ? { ...rest, multimodalManifest: sharedManifest } : { ...rest, multimodalGeneration: {
        ...multimodalGeneration, outputDirectory: multimodalGeneration.outputDirectory ?? posix.join(jobDir, "generated-input"),
      } };
    }
    const metrics = phase === "performance" && !native?.configFile && !native?.remoteConfigFile
      ? native?.engineMetrics ?? (native?.serviceProfiler?.provider === "sglang"
        ? sglangEngineMetrics
        : ["vllm:kv_cache_usage_perc", "vllm:num_requests_running", "vllm:num_requests_waiting"]) : undefined;
    if (phase && command) { command = { ...command }; delete command.engineMetrics; delete command.serviceProfiler; }
    const config = { ...(metrics ? { windowMetrics: metrics } : {}),
      ...(command && !workload ? { native: command, uploads, ...(sharedCount && !sharedManifest ? { generationCount: sharedCount } : {}),
      ...(workingDirectory ? { workingDirectory } : {}) } : { workload: workload ? { ...workload, dataset: corpus } : null }),
      ...(service ? { serviceEndpoint: service.model.endpoint, model: service.model.name, apiKey,
        endpoint: aisbenchBaseUrl(expectNonEmptyString(service.model.endpoint, "aisbench service endpoint")) } : {}),
      ...(this.config.tokenizerPath ? { tokenizerPath: this.config.tokenizerPath } : {}),
      pythonExecutable: this.config.remote.pythonExecutable, ...(this.config.remote.aisbenchWorkPath ? { aisbenchWorkPath: this.config.remote.aisbenchWorkPath } : {}),
      aisbenchVersion: this.config.remote.aisbenchVersion, podInfo: this.config.podInfo };
    // Stable across credentials rotation and attempt retries; remote private config is never persisted locally.
    const fingerprint = fingerprintConfig({ ...config, apiKey: "", bundleDigest: digest });
    const point = !!service;
    const root = phase ? join(context.paths.root, phase === "warmup" ? "profiling/warmup" : phase) : point ? join(context.paths.root, "performance") : join(context.paths.products, "aisbench");
    await mkdir(root, { recursive: true });
    const agentDir = phase === "warmup" ? root : context.paths.execution;
    await writeFile(join(agentDir, "remote-job.json"), JSON.stringify({ jobDir, fingerprint, bundleDigest: digest }) + "\n");
    const session = join(agentDir, "session.jsonl");
    const sessionLine = async (operation: string, fields: Record<string, string | number | null> = {}) => {
      const event = { at: new Date().toISOString(), operation, ...fields };
      await trajectory.append("native_event", event);
      return JSON.stringify(event) + "\n";
    };
    await writeFile(session, await sessionLine("deploy", { fingerprint }), { mode: 0o600 });
    let previousStatus: string | undefined;
    const readStatus = async (offset: number, signal: AbortSignal) => {
      const status = await client.status(jobDir, fingerprint, offset, signal);
      const entry = { state: status.state, phase: redactDiagnostic(status.phase, secrets), exitCode: status.exitCode };
      const serialized = JSON.stringify(entry);
      if (serialized !== previousStatus) {
        await appendFile(session, await sessionLine("status", entry));
        previousStatus = serialized;
      }
      return status;
    };
    let started = false, terminal = false, collected = false;
    let failure: unknown;
    const log = async (text: string) => {
      const safe = redactDiagnostic(text, secrets);
      if (safe) { await appendFile(join(agentDir, "remote.log"), safe); context.activity?.({ lines: safe.split(/\r?\n/u).filter(Boolean).slice(-20) }); }
    };
    context.activity?.({ message: "AISBench: deploying remote runner" });
    await client.deploy(context.signal);
    const scope = operationResources(context.signal, context.resources);
    const key = "aisbench-" + (phase ?? "data");
    const host = await scope.acquire({ key: key + "-host", ownership: "borrowed", acquire: async () => client });
    try {
      const job = await scope.acquire({
        key, ownership: "operation", target: host,
        recovery: { provider: "aisbench-job", operationId: identity, targetDigest: fingerprint },
        // The SSH supervisor validates the fingerprint, restart token and process identity under its job lock.
        control: async () => host.active && host.value === client,
        start: async () => jobDir,
        cleanup: {
          async stop(path, { signal }) {
            if (started && !terminal) await client.call("cancel", path, fingerprint, { restartToken: context.key.attemptId }, signal);
          },
          async confirm(path, { signal }) {
            if (!started || terminal) return;
            const stopped = await client.status(path, fingerprint, 0, signal);
            terminal = stopped.phase !== "supervisor-lost" && ["completed", "failed", "cancelled"].includes(stopped.state);
            if (!terminal) throw new Error("Cancellation not terminal");
          },
          async collect(path, { signal }) {
            if (terminal && !collected) {
              try { await client.download(path, fingerprint, root, signal); }
              catch (error) {
                await log("\nRemote artifact collection incomplete; remote job retained for recovery.\n");
                throw error;
              }
            }
          },
        },
      });
      try {
        if (shared && !sharedManifest && !native.multimodalGeneration?.outputDirectory)
          shared.release = async signal => { await client.call("release-generated-input", jobDir, fingerprint, {}, signal); };
        let status = await readStatus(0, context.signal);
        if (status.phase === "supervisor-lost") throw new EvaluatorError("CLEANUP_FAILED", "Remote supervisor lost");
        if (["missing", "failed", "cancelled"].includes(status.state)) {
          started = true; // start response can be lost; cancellation must still find the job.
          await client.call("start", jobDir, fingerprint, { config, restartToken: context.key.attemptId }, context.signal);
          await appendFile(session, await sessionLine("start"));
        } else started = true;
        let offset = 0;
        for (;;) {
          status = await readStatus(offset, context.signal);
          await log(status.log); offset = status.offset;
          context.activity?.({ message: `AISBench: ${status.phase} (${status.state})`, activity: Boolean(status.log) });
          if (status.state !== "running") break;
          await setTimeout(this.config.remote.pollIntervalSeconds * 1000, undefined, { signal: context.signal });
        }
        terminal = status.phase !== "supervisor-lost" && ["completed", "failed", "cancelled"].includes(status.state);
        if (!terminal) throw new Error("Remote measurement state is unconfirmed");
        finished?.();
        await client.download(jobDir, fingerprint, root, context.signal); collected = true;
        if (status.state !== "completed" || status.exitCode !== 0) throw new Error(`AISBench remote measurement ${status.state} (exit ${status.exitCode}); see collected artifacts`);
        const generator = workload && corpus === "gsm8k"
          ? { generator: parseGeneratorIdentity(JSON.parse(await readFile(join(root, "generator-provenance.json"), "utf8"))) } : {};
        {
          let datasetOperation;
          let expectedRequests;
          if (native.multimodalGeneration || native.multimodalManifest) {
            const plan = expectRecord(JSON.parse(await readFile(join(root, "native-plan.json"), "utf8")), "AISBench native plan");
            const summary = expectRecord(plan.multimodalGeneration, "multimodal manifest summary");
            const count = expectPositiveInteger(summary.requests, "manifest requests");
            if (shared && !sharedManifest) shared.manifest = expectNonEmptyString(summary.manifestPath, "shared generated manifest");
            if (dataOnly) {
              if (plan.multimodalAction !== action) throw new Error("Unexpected multimodal operation in remote evidence");
              datasetOperation = { action, manifestPath: expectNonEmptyString(summary.manifestPath, "manifestPath"),
                manifestSha256: expectNonEmptyString(summary.manifestSha256, "manifestSha256"), requests: count };
            } else if (!native.pressureSeconds && !native.options?.pressure) expectedRequests = native.dataCount ?? count;
          }
          const groups = workload ? await this.syntheticGroups(root, workload, service?.model.name ?? "", digest)
            : dataOnly ? [] : await readNativeGroups(root, native.concurrency, expectedRequests ?? (phase && !native.pressureSeconds && !native.options?.pressure ? native.dataCount : undefined));
          if (native.concurrency && groups.some(group => (group.concurrency === null ? !!phase : !native.concurrency?.includes(group.concurrency))))
            throw new Error("Native AISBench reported a concurrency outside the selected measurement point");
          const collections = metrics ? [{ dataset: groups.map(g => g.dataset).join(", "), concurrency: groups[0]?.concurrency ?? null,
            performanceStatus: groups.length && groups.every(g => g.status === "measured") ? "measured" : "partial",
            engine: validateServiceEvidence(JSON.parse(await readFile(join(root, "engine-window.json"), "utf8")), "engine") }]
            : !phase && native.engineMetrics
            ? await readServiceCollections(root, native) : undefined;
          const observations = { kind: "aisbench", schemaVersion: 2, unitId: input.id, planDigest: fingerprintConfig(payload),
            bundleDigest: digest, aisbenchVersion: this.config.remote.aisbenchVersion, ...generator, groups,
            phase: dataOnly ? "data" : phase ?? "performance", provenance: { bundleDigest: digest }, collections: collections ?? [], ...(datasetOperation ? { datasetOperation } : {}) };
          if (!phase) await writeFile(join(agentDir, "native-summary.json"), JSON.stringify(observations, null, 2) + "\n");
          return { summary: datasetOperation ? `AISBench multimodal ${action} completed: ${datasetOperation.manifestPath}`
            : `AISBench exited successfully; ${groups.length} native performance groups found`,
            usage: { inputTokens: null, outputTokens: null, totalTokens: null }, observations };
        }
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        try { await job.release(); }
        catch (cause) {
          await writeFile(join(root, "cleanup-unconfirmed.json"), JSON.stringify({ jobDir, fingerprint }));
          throw new EvaluatorError("CLEANUP_FAILED", "Remote cancellation unconfirmed; inspect remote-job.json before restarting",
            {}, { cause: new AggregateError([failure, cause], "AISBench failed to confirm a terminal state") });
        }
      }
    } finally { await host.release(); }
  }
}
