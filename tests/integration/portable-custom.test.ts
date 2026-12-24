import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { exportPortableArtifact } from "../../src/index.js";
import { fingerprintResumeConfig } from "../../src/core/results/run-manifest.js";
import { validateRuntimeProvenance } from "../../src/core/results/runtime-provenance.js";
import { CustomSolver } from "../../src/domains/harness/solvers/custom.js";
import { nativeRuntimeInput } from "../../src/runtimes/shared/native-solver-source.js";
import { parseRuntimeSource } from "../../src/runtimes/shared/runtime-source.js";
import { withSkillSnapshot } from "../../src/domains/harness/solvers/resources.js";
import * as docker from "../../src/infrastructure/containers/command.js";
import { EVALUATOR_PYTHON_EXECUTABLE, PINNED_NODE_IMAGE, PINNED_PYTHON_IMAGE } from "../../src/infrastructure/containers/runtime-contract.js";
import { prepareSolverLayer } from "../../src/infrastructure/containers/solver-runtime.js";
import { prepareRaySolverRuntime, retainRunSolverRuntime } from "../../src/infrastructure/ray/solver-runtime-input.js";
import { customInput, installationFor, launch, parseCustomRuntime } from "../../src/runtimes/custom/runtime.js";
import { packagePortable, verifiedArtifact } from "../../src/runtimes/shared/portable-project.js";
import { parseInvocation } from "../../src/runtimes/custom/protocol.js";

const signal = new AbortController().signal;
const entry = { executable: "node", args: ["agent.mjs"] };
const project = { path: "src", entry, portable: { files: ["agent.mjs"] } };
const build = [{ executable: "node", args: ["build.cjs"] }];

test("prebuilt custom and native entries can select ignored outputs without shipping their siblings", async () => {
  const root = await mkdtemp(join(tmpdir(), "ignored-output-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    await mkdir(join(root, "dist"));
    await writeFile(join(root, ".gitignore"), "dist/\n");
    await writeFile(join(root, "dist/agent.mjs"), "console.log(42)");
    await writeFile(join(root, "dist/auth.json"), "{}");
    const raw = { path: ".", entry: { executable: "node", args: ["dist/agent.mjs"] },
      portable: { files: ["dist/agent.mjs"] } };
    const runtime = parseCustomRuntime(raw);
    const custom = await packagePortable(runtime, await customInput(runtime, root, signal), "docker", signal);
    try {
      const native = await nativeRuntimeInput("codex", parseRuntimeSource(raw, true), root, signal);
      try {
        for (const result of [custom, native]) {
          expect(result?.files.map(f => f.target).sort()).toEqual(["runtime/.arsi-build.json", "runtime/dist/agent.mjs"]);
        }
      } finally { await native?.dispose?.(); }
    } finally { await custom.dispose?.(); }
    raw.portable.files.push("dist/auth.json");
    await expect(customInput(parseCustomRuntime(raw), root, signal)).rejects.toThrow(/Excluded|sensitive/);
    await expect(customInput(parseCustomRuntime({ ...raw, build }), root, signal)).resolves.toMatchObject({
      files: [{ target: "runtime/.gitignore" }],
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test.each([
  { files: [] }, { files: ["other"] }, { files: ["../agent.mjs"] }, { files: ["agent.mjs", "AGENT.MJS"] },
  { files: ["agent.mjs", "agent.mjs/sub"] }, { files: ["agent.mjs", ".arsi-build.json"] },
  { files: ["agent.mjs", "*.pem"] }, { files: ["agent.mjs", "x\nWORKDIR"] },
  { files: ["agent.mjs"], image: "node:latest" }, { files: ["agent.mjs"], image: "node:22\nRUN ls@" + "f".repeat(64) },
])("portable rejects invalid files and unpinned toolchains %j", portable => {
  expect(() => parseCustomRuntime({ ...project, build, portable })).toThrow();
});

test("portable requires a supported interpreter, project and Docker", async () => {
  expect(() => parseCustomRuntime({ ...project, entry: undefined })).toThrow();
  expect(() => parseCustomRuntime({ ...project, entry: { executable: "python", args: ["agent.mjs"] } })).toThrow();
  expect(() => parseCustomRuntime({ ...project, build: [{ executable: "make", cwd: "a #RUN" }] })).toThrow();
  const runtime = parseCustomRuntime(project);
  await expect(verifiedArtifact(runtime, undefined, "docker", signal)).rejects.toThrow(/frozen/);
  await expect(packagePortable(runtime, { entry: "runtime", files: [] }, "local", signal)).rejects.toThrow(/Docker/);
});

test.each(["python", "python3"])("portable %s pins the interpreter separately from the builder", async executable => {
  const root = await mkdtemp(join(tmpdir(), "portable-python-"));
  const script = { path: "src", entry: { executable, args: ["run.py", "--audit"] },
    portable: { files: ["run.py", "lib/logic.py"] } };
  const runtime = parseCustomRuntime(script);
  const steps = [{ executable: "python", args: ["-m", "py_compile", "run.py"] }];
  expect(parseCustomRuntime({ ...script, build: steps }).portable?.image).toBe(PINNED_PYTHON_IMAGE);
  expect(() => parseCustomRuntime({ ...script, portable: { files: ["lib/logic.py"] } })).toThrow(/Missing runtime.entry/);
  try {
    await mkdir(join(root, "src/lib"), { recursive: true });
    await writeFile(join(root, "src/run.py"), "from lib import logic");
    await writeFile(join(root, "src/lib/logic.py"), "print(42)");
    const prepared = await prepareRaySolverRuntime({ name: "custom", config: { runtime: script } }, "docker", root,
      () => ({ async solverRuntimeInput() {
        return packagePortable(runtime, await customInput(runtime, root, signal), "docker", signal);
      } }), signal);
    if (!prepared) throw new Error("Missing binding");
    try {
      const { input, identity } = await verifiedArtifact(runtime, prepared.binding.path, "docker", signal);
      expect(identity.runtimePythonImage).toBe(PINNED_PYTHON_IMAGE);
      const installation = await installationFor(runtime, input, "docker");
      expect(installation.commands).toEqual([]);
      expect(installation.probes[0]?.executable).toBe(EVALUATOR_PYTHON_EXECUTABLE);
      const layer = await prepareSolverLayer(installation, "linux/amd64", signal);
      expect(layer.installStage).toContain("FROM " + PINNED_PYTHON_IMAGE);
      expect(layer.copy).toContain(EVALUATOR_PYTHON_EXECUTABLE);
      const entry = launch(runtime, root, join, "run.py");
      expect(entry.executable).toBe(EVALUATOR_PYTHON_EXECUTABLE);
      expect(entry.args).toEqual(["-E", "-s", "-S", "-B", join(root, "run.py"), "--audit"]);
      await expect(verifiedArtifact({ ...runtime, entry: { executable: "node", args: ["run.py"] } },
        prepared.binding.path, "docker", signal)).rejects.toThrow(/SOURCE_CHANGED/);
    } finally { await prepared.dispose(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Ray transports only declared outputs and checks changes on receipt and resume", async () => {
  const root = await mkdtemp(join(tmpdir(), "portable-run-"));
  const source = join(root, "src");
  const lock = join(source, "package-lock.json");
  const runtime = parseCustomRuntime(project);
  const selection = { name: "custom", config: { runtime: project } };
  const prepare = (resume?: string) => prepareRaySolverRuntime(selection, "docker", root,
    () => ({ async solverRuntimeInput() {
      const packaged = await packagePortable(runtime, await customInput(runtime, root, signal), "docker", signal);
      return withSkillSnapshot(packaged, "resources", root, signal);
    } }), signal, resume);
  try {
    await mkdir(source);
    await mkdir(join(root, "resources/skills/example"), { recursive: true });
    await writeFile(join(root, "resources/skills/example/SKILL.md"), "---\nname: example\ndescription: Audit\n---\nBody");
    await writeFile(join(source, "agent.mjs"), "console.log(12)");
    await writeFile(join(source, "README"), "Keep local");
    await writeFile(lock, "{}");
    const prepared = await prepare();
    if (!prepared) throw new Error("Missing binding");
    try {
      const { binding } = prepared;
      expect(binding.entry).toBe("runtime/engine/runtime");
      expect((await readdir(binding.path)).sort()).toEqual([".arsi-build.json", "agent.mjs"]);
      const solver = new CustomSolver({ runtime, invocation: parseInvocation(undefined), resources: undefined }, {
        environmentName: "docker", configDirectory: "/nonexistent", solverRuntimeBinding: binding, services: {}, resolvePath: String,
      });
      const identity = validateRuntimeProvenance(await solver.provenance(signal));
      expect(identity.runtimeReproducibility).toBe("locked");
      expect(identity.runtimeNodeImage).toEqual(PINNED_NODE_IMAGE);
      expect((await solver.runtimeInstallation(signal)).files.map(f => f.target)).toEqual(["agent.mjs"]);
      await retainRunSolverRuntime(root, { ...binding, dispose: prepared.dispose }, signal);
      const config = { environment: { name: "docker" }, runtimeSlot: "solver", components: { solver: selection } };
      const manifest = {
        schemaVersion: 4, runId: "controlled-run", status: "completed", runtimeProvenance: identity,
        executorRuntime: { name: "custom", slot: "solver", digest: binding.digest, entry: binding.entry },
        configFingerprint: fingerprintResumeConfig(config),
      };
      await writeFile(join(root, "config.yaml"), JSON.stringify(config));
      const manifestPath = join(root, "manifest.json");
      await writeFile(manifestPath, JSON.stringify(manifest));
      const destination = join(root, "delivery");
      const receipt = await exportPortableArtifact(root, destination);
      expect(receipt.artifactDigest).toBe(identity.runtimeArtifactContent);
      expect(JSON.parse(await readFile(join(destination, "receipt.json"), "utf8"))).toEqual(receipt);
      expect(await readdir(join(destination, "files"))).toEqual(["agent.mjs"]);
      expect(execFileSync(process.execPath, ["files/agent.mjs"], {
        cwd: destination, encoding: "utf8",
      }).trim()).toEqual("12");
      await expect(exportPortableArtifact(root, destination)).rejects.toMatchObject({ code: "EEXIST" });
      expect(await readFile(join(destination, "files/agent.mjs"), "utf8")).toBe("console.log(12)");
      const invalid = join(root, "invalid");
      await writeFile(manifestPath, JSON.stringify({
        ...manifest, runtimeProvenance: { ...identity, runtimeArtifactContent: "a".repeat(64) },
      }));
      await expect(exportPortableArtifact(root, invalid)).rejects.toThrow(/SOURCE_CHANGED/);
      await writeFile(manifestPath, JSON.stringify({ ...manifest, status: "error" }));
      await expect(exportPortableArtifact(root, invalid)).rejects.toThrow(/completed/);
      await writeFile(manifestPath, JSON.stringify(manifest));
      const resumed = await prepare(root);
      try { expect(resumed?.binding.digest).toEqual(binding.digest); }
      finally { await resumed?.dispose(); }
      await writeFile(lock, '{"lockfileVersion":3}');
      await expect(prepare(root)).rejects.toThrow(/differs/);
      const changed = parseCustomRuntime({ ...project, build });
      await expect(verifiedArtifact(changed, binding.path, "docker", signal)).rejects.toThrow(/SOURCE_CHANGED/);
      await writeFile(join(binding.path, "agent.mjs"), "console.log(21)");
      await expect(verifiedArtifact(runtime, binding.path, "docker", signal)).rejects.toThrow(/SOURCE_CHANGED/);
      await writeFile(join(root, ".solver-runtime", binding.digest + ".tar.gz"), "altered");
      await expect(exportPortableArtifact(root, invalid)).rejects.toThrow(/checksum/);
      await expect(readdir(invalid)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await prepared.dispose(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("portable build runs only on the submitter, with a pinned offline context", async () => {
  const root = await mkdtemp(join(tmpdir(), "portable-build-"));
  const runtime = parseCustomRuntime({ ...project, build });
  const run = vi.spyOn(docker, "runDockerCommand").mockImplementation(async (_, args) => {
    expect(args).toContain("--network=none");
    const context = args.at(-1)!;
    const file = await readFile(join(context, "Dockerfile"), "utf8");
    expect(file).toContain("FROM " + PINNED_NODE_IMAGE);
    expect(file).toContain('RUN ["node","build.cjs"]');
    expect(await readdir(join(context, "runtime"))).toEqual(["build.cjs"]);
    const output = args[args.indexOf("--output") + 1]!.slice("type=local,dest=".length);
    await mkdir(output);
    await writeFile(join(output, "agent.mjs"), "console.log(15)");
    return { stdout: "", stderr: "" };
  });
  try {
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src", "build.cjs"), "/* build */");
    await writeFile(join(root, "src", ".env"), "never transfer");
    const prepared = await prepareRaySolverRuntime({ name: "custom", config: { runtime: { ...project, build } } },
      "docker", root, () => ({ async solverRuntimeInput() {
        return packagePortable(runtime, await customInput(runtime, root, signal), "docker", signal);
      } }), signal);
    if (!prepared) throw new Error("Missing binding");
    try {
      const solver = new CustomSolver({ runtime, invocation: parseInvocation(undefined), resources: undefined }, {
        environmentName: "docker", configDirectory: "/nonexistent", solverRuntimeBinding: prepared.binding,
        services: {}, resolvePath: String,
      });
      const provenance = validateRuntimeProvenance(await solver.provenance(signal));
      expect(provenance.runtimeBuilder).toBe(PINNED_NODE_IMAGE);
      expect((await solver.runtimeInstallation(signal)).commands).toEqual([]);
      expect(run).toHaveBeenCalledOnce();
    } finally { await prepared.dispose(); }
  } finally {
    run.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
