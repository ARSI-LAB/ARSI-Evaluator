import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { DeepagentsSolver } from "../../src/domains/harness/solvers/deepagents.js";
import { DshSolver } from "../../src/domains/harness/solvers/dsh.js";
import { HermesSolver } from "../../src/domains/harness/solvers/hermes.js";
import { JiuwenswarmSolver } from "../../src/domains/harness/solvers/jiuwenswarm.js";
import { PiSolver } from "../../src/domains/harness/solvers/pi.js";
import { SimpleAgentSolver } from "../../src/domains/harness/solvers/simpleagent.js";
import { prepareSolverLayer } from "../../src/infrastructure/containers/solver-runtime.js";
import * as uvBinary from "../../src/infrastructure/runtime-installation/uv-binary.js";
import { DEEPAGENTS_VERSION } from "../../src/runtimes/deepagents/runtime.js";
import { HERMES_VERSION } from "../../src/runtimes/hermes/runtime.js";
import { JIUWENSWARM_MIN_VERSION } from "../../src/runtimes/jiuwenswarm/runtime.js";
import { piDockerOptions } from "../../src/runtimes/pi/runtime.js";

const signal = new AbortController().signal;
const model = { name: "test", endpoint: "https://example.test/v1", api: "openai-completions", provider: null } as const;
const auth = { value: "fixture", reference: null };

function solverFor(name: string, configDirectory: string, path?: string) {
  const options = { environmentName: "docker", configDirectory };
  switch (name) {
    case "jiuwenswarm": return new JiuwenswarmSolver(path, model, auth, undefined,
      { ...options, runtime: { version: JIUWENSWARM_MIN_VERSION } });
    case "deepagents": return new DeepagentsSolver(path, model, auth, undefined,
      { ...options, runtime: { version: DEEPAGENTS_VERSION } });
    case "hermes": return new HermesSolver(path, model, auth, undefined,
      { ...options, runtime: { version: HERMES_VERSION } });
    case "dsh": return new DshSolver(path, model, auth, undefined, options);
    case "pi": return new PiSolver(path, model, auth, undefined, options);
    case "simpleagent": return new SimpleAgentSolver(model, auth, path ? { path } : undefined, undefined, {},
      undefined, piDockerOptions(options.environmentName, undefined));
    default: throw new Error("Unknown fixture solver");
  }
}

async function identify(name: string, directory: string, path?: string) {
  const solver = solverFor(name, directory, path);
  try {
    const provenance = await solver.provenance?.(signal);
    const installation = await solver.runtimeInstallation(signal);
    const layer = await prepareSolverLayer(installation, "linux/amd64", signal);
    expect(installation.files.some(file => /^resources(?:\/|$)/u.test(file.target))).toBe(false);
    return { resource: provenance?.solverResourceContent, id: installation.id, identity: layer.identity };
  } finally {
    await solver.dispose();
  }
}

afterEach(() => { vi.restoreAllMocks(); });

test.each(["jiuwenswarm", "deepagents", "pi", "simpleagent", "dsh", "hermes"])(
  "%s keeps the Docker installation stable from baseline to a Skill in a different run directory",
  async name => {
    const root = await mkdtemp(join(tmpdir(), "solver-image-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const uv = join(root, "uv");
    await writeFile(uv, "fixture Linux uv");
    vi.spyOn(uvBinary, "resolveLinuxUvBinary").mockResolvedValue({ path: uv, version: "0.9.9" });
    const directory = join(root, "round");
    const path = join(directory, "candidate");
    if (name === "deepagents") await cp("src/runtimes/deepagents/assets/default", path, { recursive: true });
    await mkdir(join(path, "skills", "demo"), { recursive: true });
    await writeFile(join(path, "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: demo\n---\nRead me.\n");
    if (name === "pi" || name === "simpleagent") {
      const extension = join(path, "extensions", "demo");
      await mkdir(extension, { recursive: true });
      await writeFile(join(extension, "package.json"), JSON.stringify({ pi: { extensions: ["./index.js"] } }));
      await writeFile(join(extension, "index.js"), "export default function init() {}");
    }
    const baseline = await identify(name, root);
    const candidate = await identify(name, directory, path);
    expect(candidate.resource).toMatch(/^sha256:/u);
    expect(candidate.resource).not.toBe(baseline.resource);
    expect(candidate.id).toBe(baseline.id);
    expect(candidate.identity).toBe(baseline.identity);
  }, 30_000,
);
