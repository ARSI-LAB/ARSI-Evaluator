import type { ResourceScopeManager } from "../../core/contracts/resources.js";
import { operationResources } from "../../core/resources/scope.js";
import { identityDigest } from "../../core/resources/recovery.js";
import { EvaluatorError } from "../../core/errors/evaluator-error.js";
import { inferenceHttpError, inferenceServiceRoot } from "../shared/inference-endpoint.js";
import { randomUUID } from "node:crypto";
import { lstat, readFile, unlink } from "node:fs/promises";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { ProfileNode } from "./profile-node.js";
import { captureServiceSamples } from "./service-sampler.js";
import { join } from "node:path";
import { promisify } from "node:util";
import { agentXAssets, resolveAgentXPython } from "./runtime.js";

const exec = promisify(execFile);

type ProfileOptions = {
  resources?: ResourceScopeManager | undefined;
  exclusive?: boolean; controlTarget?: string;
  endpoint: string; key: string; directory: string; destination: string; exportTimeoutSeconds: number;
  provider?: "vllm" | "sglang"; preset?: "full" | "timeline" | "compute" | "cache" | "bandwidth"; devices?: number[];
  nodeMetrics?: { endpoint: string; names: string[] }; analysisPython?: string; samplerPython?: string;
  collectorPython?: string; pythonExecutable?: string; serviceNode?: string; signal: AbortSignal;
};

export async function captureServiceProfile<T>(options: ProfileOptions, measure: () => Promise<T>, warmup?: () => Promise<void>) {
  const global = !options.preset || options.preset === "full" || options.preset === "timeline";
  if (global && options.exclusive !== true) throw new TypeError("Global profiling requires explicit exclusive control");
  const node = options.serviceNode ? await ProfileNode.open(options.serviceNode, options.signal) : undefined;
  const scope = operationResources(options.signal, options.resources);
  let exportFailure: unknown;
  const staging = node && await scope.acquire({
    key: "profile-export", ownership: "owned", create: async () => node,
    cleanup: { async collect(host, { signal }) {
      try { await host.finish(options.destination, signal); }
      catch (cause) { exportFailure = cause; throw cause; }
    } },
  });
  let result;
  try { result = await captureWindow({ ...options, resources: scope }, node, measure, warmup); }
  finally { await staging?.release(); }
  if (exportFailure) throw exportFailure;
  return result;
}

async function captureWindow<T>(options: ProfileOptions, node: ProfileNode | undefined, measure: () => Promise<T>, warmup?: () => Promise<void>): Promise<{ measurement: T; profile: unknown }> {
  const { directory, signal } = options;
  const base = new URL(inferenceServiceRoot(options.endpoint));
  const python = node ? { executable: "python3" } : options.collectorPython
    ? { executable: options.collectorPython } : await resolveAgentXPython(options.pythonExecutable, signal);
  const fixed = options.provider === "vllm";
  const full = options.preset === "full";
  const hardware = options.preset && !full && options.preset !== "timeline";
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
  if (options.devices && !local && !node)
    throw new Error("Run msprof on the inference service host using a loopback service endpoint and explicit physical devices");
  await mkdir(options.destination, { recursive: true });
  const sampler = options.samplerPython ?? python.executable;
  if (options.devices && !full) {
    if (node) await node.run("check", { python: sampler, config: { devices: options.devices, preset: options.preset } }, signal);
    else await exec(sampler, ["-B", join(agentXAssets, "service_sampler.py"), "--check",
      JSON.stringify({ devices: options.devices, preset: options.preset ?? "timeline" })], { signal, timeout: 30000, windowsHide: true });
  }
  if (warmup) await warmup();
  const sampling = node ? { ...options, destination: node.root + "/trace", node } : options;
  if (hardware) {
    const sampled = await captureServiceSamples(sampler, sampling, measure);
    return { measurement: sampled.measurement, profile: sampled.evidence };
  }
  let trace: string;
  if (node) trace = (await node.run("prepare", { directory, fixed }, signal)).trim();
  else {
    await mkdir(directory, { recursive: true });
    const root = await realpath(directory);
    trace = fixed ? root : await mkdtemp(join(root, "agentx-"));
    if (!fixed) await chmod(trace, 0o770);
  }
  // The canonical trace root must be shared by every controller, including SSH aliases.
  // Never steal a stale lease. It may be the only evidence of a live recording.
  const owner = randomUUID();
  const lock = join(directory, ".arsi-profile.control");
  if (!node && !local && !options.controlTarget)
    throw new TypeError("Remote global profiling requires a shared trace directory and profiling.controlTarget");
  async function lease(action: "claim" | "check" | "release", active: AbortSignal) {
    active.throwIfAborted();
    if (node) {
      await node.run("lease", { directory, action, owner, target: options.controlTarget }, active);
      return;
    }
    if (action === "claim") {
      await writeFile(lock, JSON.stringify({ version: 1, owner, target: options.controlTarget }), { flag: "wx", mode: 0o600 });
      return;
    }
    const info = await lstat(lock);
    if (!info.isFile() || info.nlink !== 1 || info.size > 4096) throw new Error("Invalid profiling lease");
    const saved = JSON.parse(await readFile(lock, "utf8"));
    if (saved.version !== 1 || saved.owner !== owner || saved.target !== options.controlTarget)
      throw new Error("Lost profiling lease");
    if (action === "release") await unlink(lock);
  }
  const collector = join(agentXAssets, "collect_profile.py");
  const args = [trace, options.destination, String(options.exportTimeoutSeconds)];
  if (fixed || options.analysisPython) {
    const baseline = join(options.destination, "existing-ranks.json");
    if (node) await node.run("baseline", { trace }, signal);
    else {
      const { stdout } = await exec(python.executable, ["-B", collector, "--snapshot", trace], { signal, windowsHide: true });
      await writeFile(baseline, stdout);
    }
    args.push(baseline);
    if (options.analysisPython) args.push(options.analysisPython);
  }
  async function post(route: string, body: object | undefined, controlSignal: AbortSignal) {
    if (node) {
      const status = Number(await node.run("http", { url: new URL(route, base).href, key: options.key, body }, controlSignal));
      if (!Number.isInteger(status) || status < 100 || status > 599) throw new Error("Invalid service node HTTP response");
      return { ok: status >= 200 && status < 300, status };
    }
    const response = await fetch(new URL(route, base), { method: "POST", redirect: "error", signal: controlSignal,
      headers: { "Content-Type": "application/json", ...(options.key ? { Authorization: "Bearer " + options.key } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    await response.body?.cancel();
    return response;
  }

  signal.throwIfAborted();
  const scope = operationResources(signal, options.resources);
  let state: "ready" | "starting" | "active" | "stopped" | "unknown" = "ready";
  const target = await scope.acquire({
    key: "profile-control", ownership: "borrowed",
    async acquire(active) { await lease("claim", active); return owner; },
    async returnLease(_, active) {
      if (state === "ready" || state === "stopped") await lease("release", active.signal);
    },
  });
  try {
    const window = await scope.acquire({
      key: "profile-window", ownership: "operation", target,
      recovery: { provider: "service-profile", operationId: identityDigest(owner),
        targetDigest: identityDigest(JSON.stringify([options.controlTarget ?? "", directory])) },
      async control(active) { await lease("check", active); return true; },
      async start() { return owner; },
      cleanup: {
        async stop(_, active) {
          if (state === "ready" || state === "stopped") return;
          state = "unknown";
          const response = await post("stop_profile", fixed ? undefined : {}, active.signal);
          if (!response.ok) throw new Error("HTTP " + response.status);
          state = "stopped";
        },
        async confirm() {
          if (state !== "ready" && state !== "stopped") throw new Error("Recording status unknown");
        },
      },
    });
    async function stopService() {
      try { await window.release(); }
      catch (cause) {
        throw new EvaluatorError("CLEANUP_FAILED", "Service stop_profile unconfirmed; check the service before collecting again", {}, { cause });
      }
    }
    let measurement: T;
    let resources: Record<string, unknown> = {};
    try {
      signal.throwIfAborted();
      state = "starting";
      const start = await post("start_profile", fixed ? undefined : { output_dir: trace, activities: ["CPU", "NPU"], record_shapes: true,
        with_stack: false, profile_by_stage: false }, AbortSignal.any([signal, AbortSignal.timeout(60000)]));
      if (!start.ok) {
        state = start.status >= 500 ? "unknown" : "ready";
        throw inferenceHttpError("start_profile", start.status);
      }
      state = "active";
      // A loopback model URL may also be an SSH tunnel. Only sample the coordinator when node access was configured.
      const localHost = full && (!!node || (local && (!!options.devices || !!options.samplerPython)));
      if (options.nodeMetrics || options.devices || localHost) {
        const sampled = await captureServiceSamples(sampler, { ...sampling, localHost }, measure, stopService);
        measurement = sampled.measurement;
        resources = sampled.evidence;
      } else measurement = await measure();
    } finally {
      // Even a lost response to start may leave the service recording. Cleanup has its own deadline.
      await stopService();
    }
    signal.throwIfAborted();
    if (node) {
      const stdout = await node.run("export", { trace, timeout: options.exportTimeoutSeconds, key: options.key,
        full, resources: { ...resources, devices: options.devices ?? [] }, baseline: fixed || !!options.analysisPython,
        analysisPython: options.analysisPython }, signal);
      return { measurement, profile: { ...resources, ...JSON.parse(stdout), preset: full ? "full" : "timeline" } };
    }
    if (full) await writeFile(join(options.destination, "sampling-summary.json"),
      JSON.stringify({ ...resources, devices: options.devices ?? [] }) + "\n");
    const { stdout } = await exec(python.executable, ["-B", collector, ...args], { signal, encoding: "utf8",
      env: { ...process.env, AGENTX_REDACT: options.key, AGENTX_FULL_PROFILE: full ? "1" : "" },
      maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    return { measurement, profile: { ...resources, ...JSON.parse(stdout), preset: full ? "full" : "timeline" } };
  } finally {
    try { await target.release(); }
    catch (cause) { throw new EvaluatorError("CLEANUP_FAILED", "Profiling control release unconfirmed", {}, { cause }); }
  }
}
