import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { agentXAssets } from "../../runtimes/agentx/runtime.js";
import { join, resolve } from "node:path";
import type { LoadedConfig } from "../../config/loaded.js";
import { expectRecord } from "../../core/validation/input.js";

type Check = (name: string, probe: () => Promise<unknown>) => Promise<void>;
const quote = (text: string) => "'" + text.replaceAll("'", "'\"'\"'") + "'";

export function inferenceSshArguments(ssh: Record<string, unknown>, directory: string): string[] {
  const sshConfigFile = typeof ssh.sshConfigFile === "string" ? resolve(directory, ssh.sshConfigFile) : undefined;
  const knownHostsFile = typeof ssh.knownHostsFile === "string" ? resolve(directory, ssh.knownHostsFile) : undefined;
  return ["-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10",
    ...(sshConfigFile ? ["-F", sshConfigFile] : []),
    ...(knownHostsFile ? ["-o", `UserKnownHostsFile=${knownHostsFile}`] : []),
    ...(ssh.port ? ["-p", String(ssh.port)] : []),
    ...(ssh.identityFile ? ["-i", resolve(directory, String(ssh.identityFile))] : [])];
}

export async function diagnoseInference(config: LoadedConfig, directory: string, signal: AbortSignal, check: Check) {
  const { benchmark, solver, services } = config.experiment;
  const mode = benchmark.config.measurementMode;
  const dataOnly = config.experiment.mode === "infer-engine" && ["prepare", "validate"].includes(String(benchmark.config.multimodalAction));
  if (!dataOnly && (benchmark.evaluationScenario !== "inference-engine" || !mode)) return;
  const model = solver.service ? services[solver.service] : undefined;
  const credential = solver.service ? config.auths[solver.service]?.value : undefined;
  const profile = expectRecord(benchmark.config.serviceProfiler ?? benchmark.config.profiling ?? {}, "profiling");
  const remote = solver.config.remote ? expectRecord(solver.config.remote, "remote") : undefined;
  const ssh = remote ? expectRecord(remote.ssh, "ssh") : solver.config.loadNode ? { host: solver.config.loadNode } : undefined;
  const sshOptions = ssh ? inferenceSshArguments(ssh, directory) : [];
  const script = await readFile(join(agentXAssets, "check_inference.py"), "utf8");
  async function probe(role: string, executable: string, options: string[], fields: object) {
    await check(role, () => new Promise<void>((resolve, reject) => {
      const process = execFile(executable, options, { signal, timeout: 30000, windowsHide: true },
        (error, _stdout, stderr) => error ? reject(new Error(role + ": " + stderr.trim().slice(-1000))) : resolve());
      process.stdin?.on("error", () => {});
      process.stdin?.end(JSON.stringify({ ...(model ? { model: model.name, endpoint: model.endpoint, key: credential } : {}), ...fields }));
    }));
  }
  const localPython = !solver.config.loadNode && typeof solver.config.pythonExecutable === "string" ? solver.config.pythonExecutable : process.env.PYTHON_BIN ?? (process.platform === "win32" ? "python" : "python3");
  const python = String(remote?.pythonExecutable ?? solver.config.pythonExecutable ?? (ssh ? "python3" : localPython));
  const textWorkload = expectRecord(benchmark.config.syntheticWorkload ?? {}, "syntheticWorkload");
  const loadArgs = ssh ? [...sshOptions,
    (ssh.user ? String(ssh.user) + "@" : "") + String(ssh.host), quote(python) + " -c " + quote(script)] : ["-c", script];
  await probe(dataOnly ? "Load generator: dataset tools and inputs" : "Load generator: model service and workload inputs", ssh ? "ssh" : python, loadArgs,
    { paths: [solver.config.tokenizerPath, ...(solver.config.loadNode ? [solver.config.tokenizer] : []), remote?.workingDirectory, remote?.aisbenchWorkPath, benchmark.config.multimodalManifest,
      benchmark.config.multimodalGeneration && expectRecord(benchmark.config.multimodalGeneration, "generation").mmmuParquetDir].filter(Boolean),
      version: remote?.aisbenchVersion,
      gsm8kGeneration: (benchmark.config.datasets === "gsm8k_gen" && benchmark.config.datasetInputTokens !== undefined)
        || textWorkload.dataset === "gsm8k" || expectRecord(textWorkload.prefixCache ?? {}, "prefixCache").enabled === true });
  if (dataOnly || mode === "performance") return;
  const node = profile.serviceNode;
  await probe("Serving node: model, profiler routes and trace directory", node ? "ssh" : localPython,
    node ? [...sshOptions, String(node), "python3 -c " + quote(script)] : ["-c", script],
    { trace: profile.traceDirectory, preset: profile.preset ?? "full", devices: profile.devices, samplerPython: profile.samplerPython, analysisPython: profile.analysisPython });
}
