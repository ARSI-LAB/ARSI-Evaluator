import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DoctorContext } from "../../core/contracts/experiment-commands.js";
import { inferenceServiceRoot } from "../shared/inference-endpoint.js";
import { agentXAssets } from "./runtime.js";

export const localProbePython = () => process.env.PYTHON_BIN ?? (process.platform === "win32" ? "python" : "python3");
export const probeSshArgs = (host: string) => ["-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10", host];
type ProbeNode = { python: string; sshArgs?: string[] };
const quote = (text: string) => "'" + text.replaceAll("'", "'\"'\"'") + "'";

export async function runPythonProbe(node: ProbeNode, script: string, fields: object, signal: AbortSignal): Promise<void> {
  const args = node.sshArgs ? [...node.sshArgs, quote(node.python) + " -c " + quote(script)] : ["-c", script];
  await new Promise<void>((resolve, reject) => {
    const child = execFile(node.sshArgs ? "ssh" : node.python, args, { signal, timeout: 30000, windowsHide: true },
      (error, _stdout, stderr) => error ? reject(new Error(stderr.trim().slice(-1000) || error.message, { cause: error })) : resolve());
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(fields));
  });
}

export async function checkInferenceService(context: DoctorContext, options: {
  load: ProbeNode; paths: string[]; dataOnly?: boolean; profile?: Record<string, unknown>; localPython?: string;
}) {
  const { experiment, signal, check } = context;
  const model = !options.dataOnly && experiment.components.driver?.service ? experiment.services[experiment.components.driver.service] : undefined;
  const service = model?.endpoint ? { model: model.name, root: inferenceServiceRoot(model.endpoint), key: context.serviceKey } : {};
  const script = await readFile(join(agentXAssets, "check_inference.py"), "utf8");
  await check(options.dataOnly ? "Load generator: dataset tools and inputs" : "Load generator: model service and workload inputs",
    () => runPythonProbe(options.load, script, { ...service, paths: options.paths }, signal));
  const profile = options.profile;
  if (!profile) return;
  const node = typeof profile.serviceNode === "string" ? { python: "python3", sshArgs: probeSshArgs(profile.serviceNode) }
    : { python: options.localPython ?? localProbePython() };
  await check("Serving node: model, profiler routes and trace directory", () => runPythonProbe(node, script, { ...service,
    trace: profile.traceDirectory, preset: profile.preset ?? "full", devices: profile.devices, samplerPython: profile.samplerPython,
    analysisPython: profile.analysisPython }, signal));
}
