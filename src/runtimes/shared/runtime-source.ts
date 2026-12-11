import { lstat, open, readFile, readdir, realpath } from "node:fs/promises";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { valid } from "semver";
import { EvaluatorError } from "../../core/errors/evaluator-error.js";
import { expectNonEmptyString, expectRecord, rejectUnknown } from "../../core/validation/input.js";
import type { ContainerPlatform, RuntimeInstallation } from "../../core/contracts/environment.js";

export type RuntimeSource = { version: string } | { path: string } | { source: "local" };

export function parseRuntimeSource(value: unknown): RuntimeSource | undefined {
  if (value === undefined) return undefined;
  const label = "benchmark.solver.config.runtime";
  const config = expectRecord(value, label);
  rejectUnknown(config, ["version", "path", "source"], label);
  if (Object.keys(config).length !== 1)
    throw new TypeError(label + " must select exactly one of version, path or source: local");
  if (config.version !== undefined) {
    const version = expectNonEmptyString(config.version, label + ".version");
    if (!/^\d[A-Za-z0-9.+!-]*$/u.test(version)) throw new TypeError(label + ".version must be an exact release version");
    return { version };
  }
  if (config.path !== undefined) return { path: expectNonEmptyString(config.path, label + ".path") };
  if (config.source === "local") return { source: "local" };
  throw new TypeError(label + ".source must be local");
}

export function exactNpmVersion(version: string, name: string): string {
  if (valid(version) !== version) throw new TypeError(name + " runtime.version must be an exact npm version");
  return version;
}

export function unavailable(name: string, message: string): EvaluatorError {
  return new EvaluatorError("ENV_RUNTIME_INSTALL_FAILED", name + ": " + message);
}

export async function fileInfo(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if (error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR"].includes(String(error.code))) return undefined;
    throw error;
  }
}

export async function readPackage(directory: string) {
  const path = join(directory, "package.json");
  if (!(await fileInfo(path))?.isFile()) return undefined;
  return expectRecord(JSON.parse(await readFile(path, "utf8")), "runtime package.json");
}

export async function pathEntries(names: readonly string[], env: NodeJS.ProcessEnv): Promise<string[]> {
  const path = Object.entries(env).find(([name]) => name.toUpperCase() === "PATH")?.[1] ?? "";
  const extensions = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat", ".ps1"] : [""];
  const candidates = [];
  for (const directory of path.split(delimiter).filter(Boolean)) {
    for (const name of names) {
      for (const extension of extensions) {
        const candidate = resolve(directory.replace(/^"|"$/gu, ""), name + extension);
        const info = await fileInfo(candidate);
        if (info?.isFile() || info?.isSymbolicLink()) candidates.push(candidate);
      }
    }
  }
  return candidates;
}

export async function packageRoot(entry: string, name: string): Promise<string | undefined> {
  const resolved = await realpath(entry);
  let directory = dirname(resolved);
  while (directory !== dirname(directory)) {
    if ((await readPackage(directory))?.name === name) return directory;
    const adjacent = join(directory, "node_modules", name);
    if ((await readPackage(adjacent))?.name === name) return adjacent;
    if (basename(directory) === "bin") {
      const global = join(dirname(directory), "lib", "node_modules", name);
      if ((await readPackage(global))?.name === name) return global;
    }
    directory = dirname(directory);
  }
}

export async function binaryPlatform(path: string): Promise<string | undefined> {
  const handle = await open(path, "r");
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(64), 0, 64, 0);
    if (bytesRead >= 20 && buffer.readUInt32BE(0) === 0x7f454c46) {
      const machine = buffer[5] === 2 ? buffer.readUInt16BE(18) : buffer.readUInt16LE(18);
      return buffer[4] === 2 && machine === 0x3e ? "linux/amd64" : buffer[4] === 2 && machine === 0xb7 ? "linux/arm64" : "linux/unsupported";
    }
    if (bytesRead >= 64 && buffer.readUInt16BE(0) === 0x4d5a) {
      const offset = buffer.readUInt32LE(60);
      const header = await handle.read(Buffer.alloc(6), 0, 6, offset);
      if (header.bytesRead !== 6 || header.buffer.readUInt32LE(0) !== 0x4550) return undefined;
      const machine = header.buffer.readUInt16LE(4);
      return machine === 0x8664 ? "win32/amd64" : machine === 0xaa64 ? "win32/arm64" : "win32/unsupported";
    }
    if (bytesRead >= 8 && [0xfeedfacf, 0xcffaedfe].includes(buffer.readUInt32BE(0))) {
      const cpu = buffer.readUInt32BE(0) === 0xfeedfacf ? buffer.readUInt32BE(4) : buffer.readUInt32LE(4);
      return cpu === 0x01000007 ? "darwin/amd64" : cpu === 0x0100000c ? "darwin/arm64" : "darwin/unsupported";
    }
  } finally { await handle.close(); }
}

export function assertBinaryPlatform(name: string, observed: string, environment: string, target?: ContainerPlatform): void {
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  const expected = environment === "local" ? `${process.platform}/${arch}` : target;
  if ((expected && observed !== expected) || (environment === "docker" && !/^linux\/(?:amd64|arm64)$/u.test(observed)))
    throw unavailable(name, `artifact platform ${observed} is incompatible with ${expected ?? "Linux Docker"}; supply a compatible artifact or source checkout`);
}

const excludedDirectory = /^(?:\.git|node_modules|target|dist|coverage|__pycache__|\.venv|\.cache|\.codex|\.claude|\.dsh|\.hermes|\.jiuwenswarm|\.local|sessions?|\.pytest_cache|\.scratch|\.pnpm-store|\.evaluator-jiuwen-wheels)$/iu;
const excludedFile = /^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|auth\.json|credentials(?:\..*)?|id_(?:rsa|ed25519)(?:\..*)?)$|\.(?:pem|key|p12|pfx)$/iu;

export async function runtimeSourceFiles(
  root: string, target: string, signal: AbortSignal, kind: "checkout" | "package" = "checkout",
  retainedDirectories: readonly string[] = [],
): Promise<RuntimeInstallation["files"]> {
  const files: RuntimeInstallation["files"] = [];
  const retained = new Set(retainedDirectories.map(directory => `${target}/${directory}`));
  async function visit(directory: string, prefix: string): Promise<void> {
    signal.throwIfAborted();
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const { name } = entry;
      const destination = `${prefix}/${name}`;
      if (excludedFile.test(name) || (excludedDirectory.test(name) && !retained.has(destination) &&
        !(kind === "package" && name === "dist"))) continue;
      const source = join(directory, name);
      if (entry.isDirectory()) await visit(source, destination);
      else if (entry.isFile()) files.push({ source, target: destination });
      else throw unavailable("Solver runtime", `unsupported snapshot entry ${destination}; use an ordinary checkout or portable artifact`);
    }
  }
  await visit(root, target);
  if (!files.length) throw unavailable("Solver runtime", "snapshot contains no files");
  return files;
}
