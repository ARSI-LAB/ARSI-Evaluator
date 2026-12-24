import type { RuntimeInstallCommand } from "../../core/contracts/environment.js";
import { expectRecord, rejectUnknown } from "../../core/validation/input.js";
import { EVALUATOR_PYTHON_EXECUTABLE, EVALUATOR_PYTHON_PREFIX, PINNED_NODE_IMAGE, PINNED_PYTHON_IMAGE } from "../../infrastructure/containers/runtime-contract.js";
import { runtimeRelativePath } from "../../infrastructure/runtime-installation/install.js";

export type PortableProject = {
  path: string;
  entry?: { executable: string; args: string[] };
  build: RuntimeInstallCommand[];
  portable?: PortableArtifact;
};

export type PortableArtifact = { files: string[]; image?: string };
const buildPath = /^[a-zA-Z0-9._+-]+(?:\/[a-zA-Z0-9._+-]+)*$/u;

export function pythonEntry(entry: PortableProject["entry"]) {
  return entry?.executable === "python" || entry?.executable === "python3";
}

export function pythonProbe(): RuntimeInstallCommand {
  return {
    executable: EVALUATOR_PYTHON_EXECUTABLE,
    args: ["-I", "-S", "-B", "-c",
      `import sys, json, hashlib; assert sys.prefix == "${EVALUATOR_PYTHON_PREFIX}" and sys.version_info[:3] == (3, 12, 14)`],
  };
}

export function parsePortable(value: unknown, entry: PortableProject["entry"], build: RuntimeInstallCommand[]): PortableArtifact {
  if (!entry) throw new TypeError("runtime.portable requires a project entry");
  if (pythonEntry(entry) && !entry.args[0]?.endsWith(".py"))
    throw new TypeError("Expected a Python .py entry in portable files");
  const data = expectRecord(value, "runtime.portable");
  rejectUnknown(data, ["files", "image"], "runtime.portable");
  if (!Array.isArray(data.files) || data.files.length === 0) throw new TypeError("Expected runtime.portable.files");
  const files = data.files.map((item) => {
    if (typeof item !== "string" || !buildPath.test(item) || /^(?:\.arsi-build\.json|state)(?:\/|$)/iu.test(item))
      throw new TypeError("Expected portable regular file names");
    return runtimeRelativePath(item);
  });
  const seen = new Set(files.map((name) => name.toLowerCase()));
  if (seen.size !== files.length || files.some(file =>
    file.split("/").some((_, i, parts) => i && seen.has(parts.slice(0, i).join("/").toLowerCase()))))
    throw new TypeError("Overlapping runtime.portable.files");
  if (!files.includes(entry.executable === "node" || pythonEntry(entry) ? entry.args[0]! : entry.executable))
    throw new TypeError("Missing runtime.entry in portable files");
  if (!build.length && data.image !== undefined) throw new TypeError("portable.image requires runtime.build");
  const image = data.image === undefined ? (pythonEntry(entry) ? PINNED_PYTHON_IMAGE : PINNED_NODE_IMAGE) : data.image;
  if (typeof image !== "string" || !/^[a-z0-9][a-z0-9._/:-]*@sha256:[a-f0-9]{64}$/u.test(image))
    throw new TypeError("Expected a digest-pinned portable.image");
  if (build.some(step => !buildPath.test(step.cwd ?? ".")))
    throw new TypeError("Invalid portable build directory");
  return { files: files.sort(), ...(build.length ? { image } : {}) };
}
