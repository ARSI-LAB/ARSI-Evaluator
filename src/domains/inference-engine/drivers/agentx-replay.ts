import type { Workload, WorkloadDriver, Measurement, PreparedDriver } from "../workload.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { expectNonEmptyString, expectPositiveNumber, expectRecord, rejectUnknown } from "../../../core/validation/input.js";
import type { EnvironmentSession, RuntimeInstallation, RuntimeRequirement } from "../../../core/contracts/environment.js";
import { TRAJECTORY_EVIDENCE_PATH } from "../../../core/contracts/result.js";
import type { AttemptContext, RuntimeProvenance } from "../../../core/contracts/component.js";
import { bindService, bindComponentService, type ServiceBinding, type PluginFactoryContext } from "../../../core/contracts/plugin.js";
import { captureServiceProfile } from "../../../runtimes/agentx/service-profile.js";
import { collectionEvidence } from "../benchmarks/shared/service-collections.js";
import { dockerHostModelEndpoint } from "../../../infrastructure/network/model-gateway.js";
import { publishTrajectory } from "../../../core/artifacts/trajectory.js";
import { readAtif } from "../../../core/artifacts/read-atif.js";
import { redactDiagnostic, redactEvidence } from "../../../core/errors/diagnostics.js";
import { StringDecoder } from "node:string_decoder";
import { AGENTX_VERSION } from "../../../runtimes/agentx/versions.js";
import { agentXUsage, successfulAgentXWindow, normalizeAgentXExport, parseWorkload, type AgentXSummary } from "../benchmarks/agentx/evidence/summary.js";
import { normalizeTelemetry, parseTelemetryConfig, type AgentXTelemetryConfig } from "../benchmarks/agentx/evidence/telemetry.js";
import { agentXAssets, agentXBridgeDigest, agentXLocalInstallation, lockAgentXLexicon, resolveAgentXPython, type AgentXLexicon } from "../../../runtimes/agentx/runtime.js";
import { startHostTelemetry, type HostNpuSampling } from "../../../runtimes/agentx/host-telemetry.js";
import { parseNetworkLatencyConfig, type AgentXNetworkLatencyConfig } from "../benchmarks/agentx/evidence/network-latency.js";

export type AgentXReplayConfig = {
  loadNode?: string;
  tokenizer?: string;
  tokenizerRevision?: string;
  trustRemoteCode: boolean;
  pythonExecutable?: string;
  cacheDir: string;
  requestTimeoutSeconds?: number;
  telemetry?: AgentXTelemetryConfig;
  networkLatency?: AgentXNetworkLatencyConfig;
};

export function parseAgentXReplayConfig(value: unknown): AgentXReplayConfig {
  const v = expectRecord(value, "agentx-replay");
  rejectUnknown(v, ["loadNode", "tokenizer", "tokenizerRevision", "trustRemoteCode", "pythonExecutable", "cacheDir", "requestTimeoutSeconds", "telemetry", "networkLatency"], "agentx-replay");
  if (v.trustRemoteCode !== undefined && typeof v.trustRemoteCode !== "boolean") throw new TypeError("agentx-replay.trustRemoteCode must be boolean");
  if (v.loadNode !== undefined && (typeof v.loadNode !== "string" || !/^[A-Za-z0-9][A-Za-z0-9.@_-]*$/u.test(v.loadNode) ||
      typeof v.tokenizer !== "string" || !posix.isAbsolute(v.tokenizer) || v.tokenizerRevision !== undefined))
    throw new TypeError("agentx.loadNode requires an SSH alias and an absolute tokenizer directory on the load node");
  return { ...(typeof v.loadNode === "string" ? { loadNode: v.loadNode } : {}), trustRemoteCode: v.trustRemoteCode === true,
    cacheDir: expectNonEmptyString(v.cacheDir ?? ".cache/agentx", "agentx-replay.cacheDir"),
    ...(v.telemetry === undefined ? {} : { telemetry: parseTelemetryConfig(v.telemetry) }),
    ...(v.networkLatency === undefined ? {} : { networkLatency: parseNetworkLatencyConfig(v.networkLatency) }),
    ...(v.tokenizer === undefined ? {} : { tokenizer: expectNonEmptyString(v.tokenizer, "agentx-replay.tokenizer") }),
    ...(v.tokenizerRevision === undefined ? {} : { tokenizerRevision: expectNonEmptyString(v.tokenizerRevision, "agentx-replay.tokenizerRevision") }),
    ...(v.pythonExecutable === undefined ? {} : { pythonExecutable: expectNonEmptyString(v.pythonExecutable, "agentx-replay.pythonExecutable") }),
    ...(v.requestTimeoutSeconds === undefined ? {} : { requestTimeoutSeconds: expectPositiveNumber(v.requestTimeoutSeconds, "agentx-replay.requestTimeoutSeconds") }) };
}

export function agentXEndpoint(endpoint: string): { url: string; endpoint: string } {
  const url = new URL(endpoint);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new TypeError("AgentX endpoint must be a credential-free HTTP(S) URL");
  const path = url.pathname.replace(/\/+$/u, "");
  return { url: url.origin, endpoint: path.endsWith("/chat/completions") ? path : `${path || "/v1"}/chat/completions` };
}

async function collect(stream: AsyncIterable<Uint8Array>, maxBytes: number): Promise<string> {
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > maxBytes) throw new Error("AgentX bridge output exceeded its protocol limit");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export class AgentXReplayDriver implements WorkloadDriver {
  readonly trajectory = "atif";
  readonly runtimeInstallation?: (signal: AbortSignal) => Promise<RuntimeInstallation>;
  private readonly binding: ServiceBinding;
  private lexicon: Promise<AgentXLexicon> | undefined;
  private loadPythonVersion?: string;
  constructor(private readonly config: AgentXReplayConfig, private readonly runtime: PluginFactoryContext) {
    if (config.telemetry) parseTelemetryConfig(config.telemetry, runtime.hardware);
    this.binding = bindComponentService(runtime);
    if (config.telemetry?.ascend && "mode" in config.telemetry.ascend && !["local", "docker"].includes(runtime.environmentName ?? ""))
      throw new TypeError("Local Ascend telemetry requires a local Docker host or local environment");
    if (this.binding.model.endpoint === null || this.binding.model.api !== "openai-completions")
      throw new TypeError("agentx-replay requires OpenAI Chat Completions");
    agentXEndpoint(this.binding.model.endpoint);
    if (config.loadNode && runtime.environmentName !== "local") throw new TypeError("AgentX SSH uses the local coordinator environment");
    if (config.loadNode && config.telemetry?.ascend && "mode" in config.telemetry.ascend)
      throw new TypeError("Select a serving node for profiling instead of coordinator NPU telemetry");
    if (runtime.environmentName === "local" && !config.loadNode)
      this.runtimeInstallation = signal => agentXLocalInstallation(config.pythonExecutable, signal);
  }
  requirements(): RuntimeRequirement[] { return []; }

  private vocabulary(signal: AbortSignal, previous?: RuntimeProvenance): Promise<AgentXLexicon> {
    if (this.config.loadNode) return this.lexicon ??= this.remoteVocabulary(this.config.loadNode, signal);
    return this.lexicon ??= lockAgentXLexicon(this.config.tokenizer ?? this.binding.model.name, this.config.tokenizerRevision,
      this.runtime.resolvePath(this.config.cacheDir), this.runtime.resolvePath, signal, previous, this.runtime.network);
  }

  private async remoteVocabulary(node: string, signal: AbortSignal): Promise<AgentXLexicon> {
    const python = await resolveAgentXPython(undefined, signal);
    const path = expectNonEmptyString(this.config.tokenizer, "AgentX load-node tokenizer");
    const { stdout } = await promisify(execFile)(python.executable, ["-B", join(agentXAssets, "load_node.py"),
      "identify", node, this.config.pythonExecutable ?? "python3", path], { signal, timeout: 120000, windowsHide: true });
    const result = expectRecord(JSON.parse(stdout), "AgentX load-node identity");
    const digest = expectNonEmptyString(result.digest, "tokenizer digest");
    if (!/^[a-f0-9]{64}$/u.test(digest)) throw new TypeError("Invalid load-node tokenizer digest");
    this.loadPythonVersion = expectNonEmptyString(result.version, "load-node Python version");
    return { source: "local:" + digest, revision: "local", digest, path };
  }

  async provenance(signal: AbortSignal, previous?: RuntimeProvenance): Promise<RuntimeProvenance> {
    const lexicon = await this.vocabulary(signal, previous);
    const pythonVersion = this.loadPythonVersion ?? (this.runtime.environmentName === "local" ? (await resolveAgentXPython(this.config.pythonExecutable, signal)).version : "3.12.14");
    return { harnessVersion: AGENTX_VERSION, bridgeDigest: await agentXBridgeDigest(signal), pythonVersion,
      lexiconSource: lexicon.source, lexiconRevision: lexicon.revision, lexiconDigest: lexicon.digest };
  }

  async prepare(session: EnvironmentSession, context: AttemptContext): Promise<PreparedDriver> {
    const lexicon = await this.vocabulary(context.signal);
    if (this.config.loadNode) {
      const python = await resolveAgentXPython(undefined, context.signal);
      return { runWorkload: (input, active) => this.execute(input, session, python.executable, join(agentXAssets, "load_node.py"), lexicon, active) };
    }
    await session.upload(lexicon.path, "agentx-tokenizer", context.signal);
    const local = this.runtime.environmentName === "local";
    if (local && !session.runtime) throw new Error("AgentX local runtime was not installed");
    const root = session.runtime?.root;
    const python = local && root ? join(root, "venv", process.platform === "win32" ? "Scripts" : "bin", process.platform === "win32" ? "python.exe" : "python")
      : "/opt/agentx/bin/python";
    const runner = local && root ? join(root, "bridge", "runner.py") : "/opt/agentx-bridge/runner.py";
    return { runWorkload: (input, active) => this.execute(input, session, python, runner, lexicon, active) };
  }

  async runWorkload(input: Workload, session: EnvironmentSession, context: AttemptContext): Promise<Measurement> {
    return await (await this.prepare(session, context)).runWorkload(input, context);
  }

  private async readBridgeTrajectory(session: EnvironmentSession, context: AttemptContext) {
    try {
      return await readAtif(context.paths.root, context.key);
    } catch (error) {
      if (this.runtime.environmentName !== "docker" || !error || typeof error !== "object" || !("code" in error) ||
        (error.code !== "EACCES" && error.code !== "EPERM")) throw error;
    }
    // The bridge's private checkpoint can still belong to the container until quiescence.
    const staging = await mkdtemp(join(tmpdir(), "arsi-agentx-trajectory-"));
    try {
      await session.download(posix.join(session.agentOutputDir, "trajectory.json"), join(staging, TRAJECTORY_EVIDENCE_PATH), context.signal);
      return await readAtif(staging, context.key);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  private async execute(input: Workload, session: EnvironmentSession, python: string, runner: string,
    lexicon: AgentXLexicon, context: AttemptContext): Promise<Measurement> {
    const workload = parseWorkload(input.payload);
    const collection = workload.collection;
    const profile = collection?.type === "profiling" ? collection.profiling : undefined;
    const binding = profile?.service ? bindService(this.runtime, profile.service) : this.binding;
    const ascend = profile ? undefined : this.config.telemetry?.ascend;
    const phase = collection?.type ?? "performance";
    const directory = join(context.paths.root, phase);
    await mkdir(directory, { recursive: true });
    let sampling: HostNpuSampling | undefined;
    const measure = () => this.executeMeasurement(input, session, python, runner, lexicon, context, binding, sampling);
    try {
      if (ascend && "mode" in ascend) {
        context.activity?.({ message: "Starting read-only NPU sampling on the host", activity: true });
        sampling = await startHostTelemetry(ascend.devices, join(directory, "host-telemetry"), context.signal,
          this.runtime.environmentName === "local" ? python : undefined);
      }
      let summary: AgentXSummary;
      if (profile) {
        const warmup = async () => {
          await this.executeMeasurement({ ...input, payload: { ...workload, concurrency: 1, traceCount: 1 } },
            session, python, runner, lexicon, context, binding, undefined, true);
        };
        const captured = await captureServiceProfile({
          endpoint: expectNonEmptyString(binding.model.endpoint, "AgentX profiling service"), key: binding.auth.value,
          ...profile, directory: profile.traceDirectory, destination: join(directory, "trace"),
          exportTimeoutSeconds: profile.exportTimeoutSeconds, signal: context.signal,
          ...(!this.config.loadNode && this.config.pythonExecutable ? { pythonExecutable: this.config.pythonExecutable } : {}),
        }, measure, profile.provider ? warmup : undefined);
        summary = captured.measurement;
        summary.deviceProfile = collectionEvidence(captured.profile, "profiling");
      } else {
        summary = await measure();
      }
      summary.artifactDirectory = phase;
      if (collection) {
        await writeFile(join(directory, "collections.json"), JSON.stringify({ points: [{ concurrency: workload.concurrency, dataset: workload.dataset,
          ...(profile ? { profiling: summary.deviceProfile } : { performanceDirectory: collection.type, performanceStatus:
            successfulAgentXWindow(summary) ? "measured" : "partial",
            ...(summary.engine ? { engine: summary.engine } : {}) }) }] }, null, 2) + "\n");
      }
      await writeFile(join(directory, "agentx-summary.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
      const finalText = `AgentX completed at ${summary.measuredConcurrency ?? workload.concurrency} concurrent session trees`;
      const usage = profile ? { inputTokens: null, outputTokens: null, totalTokens: null } : agentXUsage(summary);
      const document = await this.readBridgeTrajectory(session, context);
      if (!document) throw new Error("AgentX completed without publishing its trajectory");
      document.extra.final_text = finalText;
      document.extra.revision++;
      document.steps.push({ step_id: document.steps.length + 1, source: "system", message: finalText,
        timestamp: new Date().toISOString(), extra: { measurement: redactEvidence(summary, [binding.auth.value]) } });
      document.final_metrics.total_steps = document.steps.length;
      if (usage.inputTokens !== null) document.final_metrics.total_prompt_tokens = usage.inputTokens;
      if (usage.outputTokens !== null) document.final_metrics.total_completion_tokens = usage.outputTokens;
      if (usage.totalTokens !== null) document.final_metrics.extra = { total_tokens: usage.totalTokens };
      await publishTrajectory(join(context.paths.agent, "trajectory.json"), document);
      return { summary: finalText, usage, observations: summary };
    } catch (error) {
      if (collection) {
        const failure = { status: "failed", error: redactDiagnostic(
          error instanceof Error ? error.message : "AgentX collection failed", [binding.auth.value]) };
        const point = { dataset: workload.dataset, concurrency: workload.concurrency,
          ...(profile ? { profiling: failure } : { performanceStatus: "failed", ...failure }) };
        await writeFile(join(directory, "collections.json"), JSON.stringify({ points: [point] }, null, 2) + "\n");
      }
      throw error;
    } finally {
      if (sampling) await writeFile(join(directory, "host-telemetry.json"),
        JSON.stringify({ localAscend: await sampling.finish() }, null, 2) + "\n", "utf8");
    }
  }

  private async executeMeasurement(input: Workload, session: EnvironmentSession, python: string, runner: string,
    lexicon: AgentXLexicon, context: AttemptContext, binding: ServiceBinding, sampling?: HostNpuSampling, warmup = false) {
    const workload = parseWorkload(input.payload);
    const diagnostic = workload.collection?.type === "profiling";
    const configured = binding.model.endpoint;
    const base = this.config.loadNode ? configured : configured === this.binding.model.endpoint ? session.modelEndpoint?.baseUrl ?? configured :
      configured && this.runtime.environmentName === "docker" && session.modelEndpoint ? dockerHostModelEndpoint(configured) : configured;
    if (base === null) throw new TypeError("Missing AgentX endpoint");
    const endpoint = agentXEndpoint(base);
    const envPath = this.runtime.environmentName === "local" ? join : posix.join;
    const tokenizerPath = envPath(session.workdir, "agentx-tokenizer");
    const phase = diagnostic ? "profiling" : "performance";
    const request = { schemaVersion: 1, key: context.key, prompt: input.label, workload, ...endpoint,
      ...(this.config.loadNode ? { remoteTokenizerDigest: lexicon.digest } : {}),
      ...(workload.collection?.type === "performance" && workload.collection.engineMetrics ? { engineMetrics: {
        sampleWindow: workload.collection.sampleWindow, names: workload.collection.engineMetrics, apiKey: binding.auth.value,
        endpoint: endpoint.url + endpoint.endpoint.replace(/(?:\/v1)?\/chat\/completions$/u, "") } } : {}),
      ...(diagnostic || this.config.networkLatency === undefined ? {} : { networkLatency: this.config.networkLatency }),
      ...(diagnostic || this.config.telemetry === undefined ? {} : { telemetry: this.config.telemetry }),
      ...(sampling ? { hostAscend: sampling.targets } : {}),
      model: binding.model.name, auth: binding.auth, tokenizerPath, trustRemoteCode: this.config.trustRemoteCode,
      ...(binding.model.reasoningEffort === undefined ? {} : { reasoningEffort: binding.model.reasoningEffort }),
      artifactDir: envPath(session.workdir, warmup ? "agentx-warmup" : phase), warmup,
      outputDir: warmup ? envPath(session.workdir, phase, "warmup") : session.agentOutputDir, ...(this.config.requestTimeoutSeconds === undefined ? {} : { requestTimeoutSeconds: this.config.requestTimeoutSeconds }) };
    const args = this.config.loadNode ? [runner, "run", this.config.loadNode, this.config.pythonExecutable ?? "python3",
      lexicon.path, await agentXBridgeDigest(context.signal)] : [runner];
    const handle = await session.start({ executable: python, args, cwd: session.workdir,
      env: { PYTHONDONTWRITEBYTECODE: "1", PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" }, input: Buffer.from(JSON.stringify(request)) }, context.signal);
    try {
      const observedOutput = async () => {
        const decoder = new StringDecoder("utf8");
        let pending = ""; let terminal = "";
        for await (const chunk of handle.stdout) {
          pending += decoder.write(Buffer.from(chunk));
          if (pending.length > 16 * 1024 * 1024) throw new TypeError("AgentX output exceeds protocol limit");
          let newline: number;
          while ((newline = pending.indexOf("\n")) >= 0) {
            const line = pending.slice(0, newline); pending = pending.slice(newline + 1);
            const value: unknown = JSON.parse(line);
            if (value && typeof value === "object" && "type" in value && value.type === "activity") {
              if ("message" in value && value.message === "AgentX: harness output received") context.activity?.({ message: "AgentX is running; harness activity received" });
            } else {
              if (terminal) throw new TypeError("Multiple AgentX terminal messages");
              terminal = line;
            }
          }
        }
        pending += decoder.end();
        if (pending.trim()) { if (terminal) throw new TypeError("Multiple AgentX terminal messages"); terminal = pending; }
        return terminal;
      };
      const [stdout, stderr, exit] = await Promise.all([observedOutput(), collect(handle.stderr, 1024 * 1024), handle.done]);
      const logDirectory = join(context.paths.root, phase);
      await writeFile(join(logDirectory, warmup ? "warmup-stderr.log" : "bridge-stderr.log"), redactDiagnostic(stderr, [binding.auth.value]), "utf8");
      context.signal.throwIfAborted();
      if (exit.code !== 0 || exit.signal !== null) throw new Error("AgentX Harness failed; see collected Harness artifacts and bridge-stderr.log");
      const lines = stdout.trim().split(/\r?\n/u);
      if (lines.length !== 1) throw new TypeError("Malformed AgentX terminal protocol");
      const terminal = expectRecord(JSON.parse(lines[0] ?? ""), "AgentX terminal result");
      if (terminal.schemaVersion !== 1 || terminal.type !== "result") throw new TypeError("AgentX bridge returned no measurement");
      const summary = normalizeAgentXExport(terminal.export, workload, { source: lexicon.source, revision: lexicon.revision, digest: lexicon.digest }, terminal.replayCoverage,
        diagnostic || this.config.networkLatency === undefined ? undefined : { config: this.config.networkLatency, probes: terminal.networkLatencyProbes });
      let telemetry = terminal.telemetry;
      if (sampling) telemetry = { ...expectRecord(telemetry, "host telemetry evidence"), localAscend: await sampling.finish() };
      if (this.config.telemetry && !diagnostic) summary.telemetry = normalizeTelemetry(this.config.telemetry, binding.model.name, telemetry);
      if (diagnostic && !successfulAgentXWindow(summary)) throw new Error("AgentX diagnostic replay has missing or failed requests");
      if (workload.collection?.type === "performance" && workload.collection.engineMetrics) {
        summary.engine = collectionEvidence(terminal.engine, "engine");
        if (typeof summary.engine.rawSeries === "string") summary.engine.rawSeries = posix.join("outputs", summary.engine.rawSeries);
      }
      return summary;
    } catch (error) {
      await handle.stop(500);
      throw error;
    }
  }
}
