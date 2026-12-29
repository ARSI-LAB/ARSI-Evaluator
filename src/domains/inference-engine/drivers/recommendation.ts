import type { Workload, WorkloadDriver, Measurement } from "../workload.js";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { startHostTelemetry, type HostNpuSampling } from "../../../runtimes/agentx/host-telemetry.js";
import { performanceClient } from "../benchmarks/recommendation/config.js";
import { RecommendationWorker } from "./recommendation-worker.js";
import { parseTelemetryConfig } from "../benchmarks/agentx/evidence/telemetry.js";
import { agentXBridgeDigest } from "../../../runtimes/agentx/runtime.js";
import { captureServiceProfile } from "../../../runtimes/agentx/service-profile.js";
import { inferenceHttpError } from "../../../runtimes/shared/inference-endpoint.js";
import { parseProfileConfig, collectionEvidence } from "../benchmarks/shared/service-collections.js";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { TrajectoryWriter } from "../../../core/artifacts/trajectory.js";
import type { EnvironmentSession } from "../../../core/contracts/environment.js";
import type { ServiceBinding } from "../../../core/contracts/plugin.js";
import type { AttemptContext } from "../../../core/contracts/component.js";
import type { JsonValue } from "../../../core/contracts/task.js";
import { redactDiagnostic } from "../../../core/errors/diagnostics.js";
import { assertJsonValue, expectNonEmptyString, expectPositiveInteger, expectRecord, rejectUnknown } from "../../../core/validation/input.js";

const runner = fileURLToPath(new URL("../../../runtimes/sglang-gr/assets/measure.py", import.meta.url));

function clientFailure(label: string, stderr: string, key: string) {
  const diagnostic = stderr.trimEnd();
  const status = /(?:^|\n)GR_SERVICE_AUTH_HTTP=(401|403)(?:\r?\n|$)/u.exec(diagnostic)?.[1];
  if (status) return inferenceHttpError("recommendation", Number(status));
  return new Error(label + ": " + redactDiagnostic(diagnostic.slice(-1000), [key]));
}

export function parseRecommendationDriverConfig(value: unknown) {
  const v = expectRecord(value, "recommendation driver");
  rejectUnknown(v, ["pythonExecutable", "requestTimeoutSeconds", "tokenizerPath", "lengthToleranceTokens", "telemetry"], "recommendation driver");
  if (v.lengthToleranceTokens !== undefined && v.tokenizerPath === undefined) throw new TypeError("lengthToleranceTokens requires tokenizerPath");
  return { telemetry: v.telemetry === undefined ? undefined : parseTelemetryConfig(v.telemetry), pythonExecutable: expectNonEmptyString(v.pythonExecutable ?? "python3", "pythonExecutable"),
    requestTimeoutSeconds: expectPositiveInteger(v.requestTimeoutSeconds ?? 600, "requestTimeoutSeconds"),
    lengthToleranceTokens: v.lengthToleranceTokens === undefined || v.lengthToleranceTokens === 0 ? 0 : expectPositiveInteger(v.lengthToleranceTokens, "lengthToleranceTokens"),
    tokenizerPath: v.tokenizerPath === undefined ? null : expectNonEmptyString(v.tokenizerPath, "tokenizerPath") };
}

export class RecommendationDriver implements WorkloadDriver {
  readonly trajectory = "atif";
  constructor(private readonly config: ReturnType<typeof parseRecommendationDriverConfig>, private readonly service: ServiceBinding, private readonly engine: "sglang" | "vllm") {}
  requirements() { return []; }
  async provenance(signal: AbortSignal) {
    const hash = createHash("sha256");
    for (const file of ["measure.py", "prepare_dataset.py"])
      hash.update(await readFile(new URL("../../../runtimes/sglang-gr/assets/" + file, import.meta.url), { signal }));
    return { clientSha256: hash.digest("hex"), collectorSha256: await agentXBridgeDigest(signal) };
  }

  async runWorkload(input: Workload, session: EnvironmentSession, context: AttemptContext): Promise<Measurement> {
    const payload = input.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload) || !payload.workload) throw new TypeError("Missing GR workload");
    const service = this.service;
    const { signal } = context;
    const trajectory = new TrajectoryWriter(join(context.paths.execution, "trajectory.json"), context.key);
    const directory = join(context.paths.root, payload.collection === "profiling" ? "profiling" : "performance");
    const output = join(directory, "outputs");
    let sampling: HostNpuSampling | undefined;
    try {
      await trajectory.append("start", { solver: this.engine + "-gr" });
      const diagnostic = payload.collection === "profiling";
      const phase = diagnostic ? "profiling" : "performance";
      await mkdir(output, { recursive: true });
      const request = { ...payload, protocol: this.engine, model: service.model.name, endpoint: service.model.endpoint, apiKey: service.auth.value,
        timeout: this.config.requestTimeoutSeconds, output, tokenizerPath: this.config.tokenizerPath,
        lengthToleranceTokens: this.config.lengthToleranceTokens };
      if (diagnostic) {
        const profile = parseProfileConfig(payload.profiling);
        const diagnosticRequests = profile.traceCount ?? expectPositiveInteger(expectRecord(payload.workload, "workload").concurrency, "concurrency");
        const child = spawn(this.config.pythonExecutable, ["-B", runner], {
          cwd: session.workdir, env: { ...process.env, PYTHONUTF8: "1" }, signal, windowsHide: true, stdio: "pipe",
        });
        const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
        const stderr = text(child.stderr);
        const closed = once(child, "close");
        // Spawn failure or cancellation may arrive while the shared collector is preparing its node.
        void closed.catch(() => {});
        child.stdin.on("error", () => {}); // Exit status and stderr carry broken-pipe failures.
        try {
          child.stdin.write(JSON.stringify({ ...request, diagnosticRequests }) + "\n");
          const failure = async () => clientFailure("GR diagnostic client failed", await stderr, service.auth.value);
          const captured = await captureServiceProfile({ resources: context.resources, ...profile, collectorPython: this.config.pythonExecutable, endpoint: expectNonEmptyString(service.model.endpoint, "endpoint"),
            key: service.auth.value, directory: profile.traceDirectory, destination: join(directory, "trace"),
            exportTimeoutSeconds: profile.exportTimeoutSeconds, signal }, async () => {
            child.stdin.write("measure\n");
            const line = await lines.next();
            if (line.done) throw await failure();
            return expectRecord(JSON.parse(line.value), "profiled GR request");
          }, async () => {
            if ((await lines.next()).value !== "ready") throw await failure();
          });
          child.stdin.end("verify\n");
          const [code] = await closed;
          if (code !== 0) throw await failure();
          const shared = collectionEvidence(captured.profile, "profiling");
          const profileEvidence = { ...shared, deviceEvidence: shared.status === "measured", ...captured.measurement };
          assertJsonValue(profileEvidence, "GR diagnostic evidence");
          await trajectory.append("end", { collection: phase }, true);
          return { observations: { workload: payload.workload, profile: profileEvidence }, summary: "Captured GR diagnostic window",
            usage: { inputTokens: null, outputTokens: null, totalTokens: null } };
        } finally {
          child.stdin.destroy();
          if (child.exitCode === null && child.signalCode === null) child.kill();
          await closed.catch(() => {});
        }
      }
      const ascend = this.config.telemetry?.ascend;
      if (ascend && "mode" in ascend) sampling = await startHostTelemetry(ascend.devices, directory, signal, this.config.pythonExecutable);
      const npuTargets = sampling?.targets ?? (ascend && "endpoint" in ascend ? [ascend] : []);
      const result = await this.performance(session, context, { ...request, npuTargets }, payload.reuseClient === true);
      const jsonl = await readFile(join(output, "session.jsonl"), { encoding: "utf8", signal });
      const samples: JsonValue[] = jsonl.trim().split("\n").filter(Boolean).map(line => {
        const row: unknown = JSON.parse(line);
        assertJsonValue(row, "GR sample");
        return row;
      });
      const counters = result.counters;
      assertJsonValue(counters, "GR counters");
      const inputTokens = result.inputTokens;
      assertJsonValue(inputTokens, "GR input tokens");
      const wallSeconds = result.wallSeconds;
      if (typeof wallSeconds !== "number" || !Number.isFinite(wallSeconds) || wallSeconds < 0) throw new TypeError("Invalid GR measurement window");
      const npuTelemetry = result.npuTelemetry;
      assertJsonValue(npuTelemetry, "NPU samples");
      const observations = { protocol: this.engine, npuTelemetry, version: 2, engine: collectionEvidence(result.engine, "engine"), wallSeconds, workload: payload.workload, samples, counters, inputTokens,
        promptPoolSize: expectPositiveInteger(result.promptPoolSize, "promptPoolSize"), resetOk: this.engine === "vllm" ? null : result.resetOk === true };
      await trajectory.append("end", { samples: samples.length, resetOk: observations.resetOk }, true);
      return { observations, summary: `${this.engine}-gr recorded ${samples.length} warmup and measured requests`,
        usage: { inputTokens: null, outputTokens: null, totalTokens: null } };
    } finally {
      if (sampling) await sampling.finish();
      await trajectory.close();
      await copyFile(join(output, "session.jsonl"), join(session.executionOutputDir, "session.jsonl")).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }

  private async performance(session: EnvironmentSession, context: AttemptContext, request: object, reuse: boolean) {
    const { signal, resources } = context;
    const failure = (stderr: string) => clientFailure(this.engine + "-gr measurement failed", stderr, this.service.auth.value);
    if (reuse && resources && this.engine === "sglang") {
      const { value } = await resources.acquire({
        key: performanceClient.key, scope: performanceClient.scope, ownership: "owned",
        create: async () => new RecommendationWorker(this.config.pythonExecutable, runner),
        cleanup: { release: (client, cleanup) => client.close(cleanup.signal) },
      });
      return value.measure(request, signal, failure);
    }
    const handle = await session.start({ executable: this.config.pythonExecutable, args: ["-B", runner], cwd: session.workdir,
      env: { PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" }, outputBufferBytes: null, input: Buffer.from(JSON.stringify(request)) }, signal);
    try {
      const [exit, stdout, stderr] = await Promise.all([handle.done, text(handle.stdout), text(handle.stderr)]);
      signal.throwIfAborted();
      if (exit.code !== 0 || exit.signal !== null) throw failure(stderr);
      return expectRecord(JSON.parse(stdout), "GR terminal evidence");
    } catch (error) {
      await handle.stop(500);
      throw error;
    }
  }
}
