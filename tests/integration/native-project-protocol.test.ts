import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { inspectHarnessRuntime, exportPortableArtifact } from "../../src/index.js";
import { fingerprintResumeConfig } from "../../src/core/results/run-manifest.js";
import { validateRuntimeProvenance } from "../../src/core/results/runtime-provenance.js";
import { copyRuntimeArchive, prepareRaySolverRuntime, projectSolverRuntime, receiveRuntimeArchive,
  retainRunSolverRuntime, stageSolverRuntime } from "../../src/infrastructure/ray/solver-runtime-input.js";
import { prepareLocalRuntime } from "../../src/infrastructure/runtime-installation/install.js";
import { prepareSolverLayer } from "../../src/infrastructure/containers/solver-runtime.js";
import { runDockerCommand } from "../../src/infrastructure/containers/command.js";
import { DockerRuntime } from "../../src/infrastructure/containers/runtime.js";
import { EVALUATOR_PYTHON_EXECUTABLE, PINNED_NODE_IMAGE, PINNED_PYTHON_IMAGE } from "../../src/infrastructure/containers/runtime-contract.js";
import { createNativeRuntimeProvider, discoverNativeSolver, nativeRuntimeInput,
  type NativeSolverName } from "../../src/runtimes/shared/native-solver-source.js";
import { parseRuntimeSource } from "../../src/runtimes/shared/runtime-source.js";


const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "native-project-"));
  roots.push(root);
  await mkdir(join(root, "project"));
  return root;
}
const signal = new AbortController().signal;
const select = (name: NativeSolverName, directory: string, runtime: unknown, environmentName = "local") =>
  createNativeRuntimeProvider(name, parseRuntimeSource(runtime, true)!, {
    environmentName, configDirectory: directory, services: {}, resolvePath: path => join(directory, path),
  }, {});

test.each([
  ["codebuddy", "@tencent-ai/codebuddy-code", "codebuddy", "bin/codebuddy"],
  ["kimicode", "@moonshot-ai/kimi-code", "kimi", "dist/main.mjs"],
  ["minimaxcode", "@minimax-ai/code", "mcode", "cli.js"],
  ["qwencode", "@qwen-code/qwen-code", "qwen", "cli-entry.js"],
] as const)("%s CLI file resolves to its installed package and preserves sibling assets", async (name, pkg, command, file) => {
  const root = await workspace();
  const path = join(root, "project", file);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, "throw Error('inspection must not run this')");
  await writeFile(join(root, "project/package.json"), JSON.stringify({ name: pkg, version: "1.0.0", bin: { [command]: "./" + file } }));
  await writeFile(join(root, "project/package-lock.json"), "{}");
  await writeFile(join(root, "project/sibling.js"), "export default 1;");
  await writeFile(join(root, "private.txt"), "outside");
  const selected = await inspectHarnessRuntime({ solver: { name, config: { runtime: { path } } }, directory: root, signal });
  expect(selected.inspection.kind).toBe("package");
  expect(selected.config.path).toBe(await realpath(join(root, "project")));
  const direct = await discoverNativeSolver(name, { path }, root, {}, "local");
  expect(direct).toEqual(await discoverNativeSolver(name, { path: "project" }, root, {}, "local"));
  const input = await nativeRuntimeInput(name, { path }, root, signal);
  try {
    expect(input?.entry).toBe("runtime");
    expect(input?.files.map(item => item.target).sort()).toEqual(["runtime/" + file,
      "runtime/package.json", "runtime/package-lock.json", "runtime/sibling.js"].sort());
    await expect(discoverNativeSolver(name, { path: "project/sibling.js" }, root, {}, "local"))
      .rejects.toThrow(/not the package CLI entry/);
  } finally { await input?.dispose?.(); }
});

test("a standalone Node script survives archive transfer without packaging its parent directory", async () => {
  const root = await workspace();
  const cli = join(root, "agent.cjs");
  await writeFile(cli, 'console.log(process.argv.includes("--version") ? "my-cli v2.1.4-rc.1\\nprivate text" : "--print --output-format");');
  await writeFile(join(root, "secret.txt"), "never send");
  const selection = { name: "claudecode", config: { runtime: { path: "agent.cjs" } } };
  const selected = await inspectHarnessRuntime({ solver: selection, directory: root, signal });
  expect(selected.config.path).toBe(await realpath(cli));
  expect(selected.source).toBeUndefined();
  const payload = (await stageSolverRuntime(selection, "docker", root, () => ({
    solverRuntimeInput: (config, directory, active) => nativeRuntimeInput("claudecode", parseRuntimeSource(config.runtime, true), directory, active),
  }), signal))!;
  try {
    expect(payload.entry).toBe("runtime/agent.cjs");
    const archive = await receiveRuntimeArchive(join(root, "inbox"), payload.digest,
      (async function* () { yield await readFile(payload.file); })(), signal);
    const path = await copyRuntimeArchive(archive, join(root, "worker"), payload.digest, signal);
    await expect(readFile(join(path, "runtime/secret.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    await rm(cli);
    const provider = select("claudecode", path, projectSolverRuntime(selection, payload).config.runtime);
    try {
      const installed = await prepareLocalRuntime(await provider.runtimeInstallation!(signal), join(root, "cache"), signal);
      const receipt = await readFile(join(installed.root, "selected-cli.json"), "utf8");
      expect(JSON.parse(receipt)).toMatchObject({ version: "2.1.4-rc.1", entry: "source/agent.cjs", native: false });
      expect(receipt).not.toContain("private text");
    } finally { await provider.dispose(); }
  } finally { await payload.dispose(); }
}, 30_000);

test("a fork can use its matching package bin with a build, ambiguous entries require an explicit choice", async () => {
  const root = await workspace();
  const manifest = join(root, "project/package.json");
  const build = [{ executable: "node", args: ["compile.cjs"] }];
  const runtime = { path: "project", build };
  await writeFile(manifest, JSON.stringify({ name: "my-cli", bin: { mcode: "first.js", mmc: "second.js" } }));
  await expect(discoverNativeSolver("minimaxcode", runtime, root, {}, "local")).rejects.toThrow(/multiple CLI/);
  expect(await discoverNativeSolver("minimaxcode", { ...runtime, entry: { executable: "node", args: ["second.js"] } },
    root, {}, "local")).toMatchObject({ entry: "second.js" });
  await writeFile(manifest, JSON.stringify({ name: "my-cli", bin: { mcode: "../first.js" } }));
  await expect(discoverNativeSolver("minimaxcode", runtime, root, {}, "local")).rejects.toThrow();
  await writeFile(manifest, JSON.stringify({ name: "my-cli", bin: { mcode: "./out.cjs", mmc: "out.cjs" } }));
  await writeFile(join(root, "project/compile.cjs"), `require("fs").writeFileSync("out.cjs",
    'console.log(process.argv.includes("--version") ? "1.2.3" : "--file");');`);
  const provider = select("minimaxcode", root, runtime);
  try {
    const result = await prepareLocalRuntime(await provider.runtimeInstallation!(signal), join(root, "cache"), signal);
    expect(JSON.parse(await readFile(join(result.root, "selected-cli.json"), "utf8")))
      .toMatchObject({ version: "1.2.3", native: false, entry: "source/out.cjs" });
    await expect(readFile(join(root, "project/out.cjs"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await provider.dispose(); }
}, 30_000);

test("compatible Python projects use a script entry and a pinned Docker interpreter", async () => {
  const root = await workspace();
  const file = join(root, "project/cli.py");
  await writeFile(file, 'import sys\nassert sys.argv[1] == "mode"\nprint("1.2.4" if "--version" in sys.argv else "--print --output-format")\n');
  const executable = process.platform === "win32" ? "python" : "python3";
  const runtime = { path: "project", entry: { executable, args: ["cli.py", "mode"] } };
  for (const args of [["../cli.py"], ["-c", "import os"], []]) {
    expect(() => parseRuntimeSource({ path: "project", entry: { executable, args } }, true)).toThrow();
  }
  const docker = select("claudecode", root, runtime, "docker");
  try {
    const installation = await docker.runtimeInstallation!(signal);
    expect(installation.dockerPython).toBe(true);
    const layer = await prepareSolverLayer(installation, "linux/amd64", signal);
    expect(layer.installStage).toContain(PINNED_PYTHON_IMAGE);
    expect(layer.installStage).toContain(EVALUATOR_PYTHON_EXECUTABLE);
    expect(layer.copy).toContain(EVALUATOR_PYTHON_EXECUTABLE);
    const plan = installation.files.find(file => file.target === "selection.json")!;
    expect(JSON.parse(await readFile(plan.source, "utf8")).interpreter).toBe(EVALUATOR_PYTHON_EXECUTABLE);
  } finally { await docker.dispose(); }
  if (spawnSync(executable, ["--version"]).status !== 0) return;
  const local = select("claudecode", root, runtime);
  try {
    const result = await prepareLocalRuntime(await local.runtimeInstallation!(signal), join(root, "cache"), signal);
    const meta = JSON.parse(await readFile(join(result.root, "selected-cli.json"), "utf8"));
    expect(meta).toMatchObject({ interpreter: executable, entry: "source/cli.py", version: "1.2.4", args: ["mode"] });
    expect(execFileSync(meta.interpreter, [join(result.root, meta.entry), ...meta.args, "--version"], { encoding: "utf8" }).trim()).toBe("1.2.4");
  } finally { await local.dispose(); }
}, 30_000);

test("Kimi rejects a CLI with version and help output but no ACP handshake", async () => {
  const root = await workspace();
  await writeFile(join(root, "invalid.cjs"), 'console.log(process.argv.includes("--version") ? "2.7.0" : "bad ACP");');
  const provider = select("kimicode", root, { path: "invalid.cjs" });
  try {
    await expect(prepareLocalRuntime(await provider.runtimeInstallation!(signal), join(root, "cache"), signal))
      .rejects.toThrow(/ACP|JSON|probe/u);
  } finally { await provider.dispose(); }
}, 30_000);

test("ZCode selects the CLI application version instead of the desktop or nested package", async () => {
  const root = await workspace();
  const project = join(root, "project");
  await mkdir(join(project, "apps/zcode-cli/packages/cli"), { recursive: true });
  await writeFile(join(project, "pnpm-workspace.yaml"), "packages: []");
  await writeFile(join(project, "pnpm-lock.yaml"), "");
  for (const [path, version] of [[".", "3.18.0"], ["apps/zcode-cli", "0.17.1"],
    ["apps/zcode-cli/packages/cli", "0.1.0"]] as const)
    await writeFile(join(project, path, "package.json"), JSON.stringify({ version }));
  expect(await discoverNativeSolver("zcode", { path: "project" }, root, {}, "local"))
    .toMatchObject({ kind: "checkout", version: "0.17.1" });
  await writeFile(join(project, "build.cjs"), [
    'const fs = require("node:fs");',
    'const out = "apps/zcode-cli/packages/cli/dist";',
    'fs.mkdirSync(out);',
    'fs.writeFileSync(out + "/zcode.cjs", \'console.log(process.argv.includes("--version") ? "0.17.1" : "--prompt --json --mode");\');',
  ].join("\n"));
  const provider = select("zcode", root, { path: "project", build: [{ executable: "node", args: ["build.cjs"] }] });
  try {
    const installed = await prepareLocalRuntime(await provider.runtimeInstallation!(signal), join(root, "cache"), signal);
    expect(JSON.parse(await readFile(join(installed.root, "selected-cli.json"), "utf8")).version).toBe("0.17.1");
    expect(await provider.provenance!(signal)).toMatchObject({
      runtimeArtifactMode: "built-on-target", runtimeReproducibility: "limited",
    });
  } finally { await provider.dispose(); }
}, 30000);

test("native portable CLI projects retain their solver protocol, survive worker transfer and export only outputs", async () => {
  const root = await workspace();
  const runtime = { path: "project", entry: { executable: "node", args: ["agent.mjs"] }, portable: { files: ["agent.mjs"] } };
  const selection = { name: "claudecode" as const, config: { runtime } };
  const source = parseRuntimeSource(runtime, true)!;
  expect(() => parseRuntimeSource({ ...runtime, entry: undefined }, true)).toThrow(/entry/);
  expect(() => parseRuntimeSource({ ...runtime, portable: { files: ["helper.js"] } }, true)).toThrow(/entry/);
  expect(() => parseRuntimeSource(runtime, "project")).toThrow();
  await writeFile(join(root, "project/agent.mjs"), 'console.log(process.argv.includes("--version") ? "1.0.1" : "--print --output-format");');
  await writeFile(join(root, "project/notes.txt"), "private");
  await expect(nativeRuntimeInput(selection.name, source, root, signal, undefined, "local")).rejects.toThrow(/Docker/);
  const unbound = select(selection.name, root, runtime, "docker");
  try { await expect(unbound.runtimeInstallation!(signal)).rejects.toThrow(/frozen/); }
  finally { await unbound.dispose(); }
  const prepared = await prepareRaySolverRuntime(selection, "docker", root, () => ({
    solverRuntimeInput: (_, directory, active) => nativeRuntimeInput(selection.name, source, directory, active),
  }), signal);
  if (!prepared) throw new Error("Missing native project binding");
  const { binding } = prepared;
  const worker = () => createNativeRuntimeProvider(selection.name, source, {
    environmentName: "docker", configDirectory: "/nonexistent", solverRuntimeBinding: binding, services: {}, resolvePath: String,
  }, {});
  const provider = worker();
  try {
    await rm(join(root, "project"), { recursive: true });
    const identity = validateRuntimeProvenance(await provider.provenance!(signal));
    expect(identity).toMatchObject({ harness: "claudecode", runtimeArtifactMode: "portable", runtimeReproducibility: "locked", runtimePlatform: "linux/amd64" });
    const installation = await provider.runtimeInstallation!(signal);
    expect(installation.files.filter(file => file.target.startsWith("source/")).map(file => file.target)).toEqual(["source/agent.mjs"]);
    const plan = installation.files.find(file => file.target === "selection.json")!;
    expect(JSON.parse(await readFile(plan.source, "utf8"))).toMatchObject({ build: [], probe: { flags: ["--print", "--output-format"] } });
    await retainRunSolverRuntime(root, { ...binding, dispose: prepared.dispose }, signal);
    const config = { environment: { name: "docker" }, runtimeSlot: "solver", components: { solver: selection } };
    const manifest = {
      schemaVersion: 4, runId: "native-run", status: "completed", runtimeProvenance: identity,
      executorRuntime: { name: selection.name, slot: "solver", digest: binding.digest, entry: binding.entry },
      configFingerprint: fingerprintResumeConfig(config),
    };
    await writeFile(join(root, "config.yaml"), JSON.stringify(config));
    const path = join(root, "manifest.json");
    await writeFile(path, JSON.stringify(manifest));
    const destination = join(root, "delivery");
    expect((await exportPortableArtifact(root, destination)).artifactDigest).toBe(identity.runtimeArtifactContent);
    expect(execFileSync(process.execPath, ["files/agent.mjs", "--version"], { cwd: destination, encoding: "utf8" }).trim()).toBe("1.0.1");
    await writeFile(path, JSON.stringify({
      ...manifest, runtimeProvenance: { ...identity, runtimeRecipeContent: "f".repeat(64) },
    }));
    await expect(exportPortableArtifact(root, join(root, "altered"))).rejects.toThrow(/SOURCE_CHANGED/);
    await writeFile(join(binding.path, "agent.mjs"), "console.log(3)");
    const changed = worker();
    try { await expect(changed.runtimeInstallation!(signal)).rejects.toThrow(/SOURCE_CHANGED/); }
    finally { await changed.dispose(); }
  } finally { await provider.dispose(); await prepared.dispose(); }
}, 30_000);

test.skipIf(process.env.EVALUATOR_TEST_DOCKER !== "1")("Docker builds a native CLI once and runs only the staged output", async () => {
  const root = await workspace();
  const active = AbortSignal.timeout(180_000);
  const runtime = {
    path: "project", entry: { executable: "node", args: ["dist/cli.cjs"] },
    build: [{ executable: "node", args: ["compile.cjs"] }], portable: { files: ["dist/cli.cjs"] },
  };
  const selection = { name: "claudecode" as const, config: { runtime } };
  const source = parseRuntimeSource(runtime, true)!;
  const script = 'console.log(process.argv.includes("--version") ? "1.2.5" : process.argv.includes("--help") ? "--print --output-format" : "compiled");';
  await writeFile(join(root, "project/compile.cjs"), `const fs = require("node:fs");
    fs.mkdirSync("dist"); fs.writeFileSync("dist/cli.cjs", ${JSON.stringify(script)});`);
  const prepared = await prepareRaySolverRuntime(selection, "docker", root, () => ({
    solverRuntimeInput: (_, directory, signal) => nativeRuntimeInput(selection.name, source, directory, signal),
  }), active);
  if (!prepared) throw new Error("Missing native project binding");
  const provider = createNativeRuntimeProvider(selection.name, source, {
    environmentName: "docker", configDirectory: "/nonexistent", solverRuntimeBinding: prepared.binding, services: {}, resolvePath: String,
  }, {});
  try {
    await rm(join(root, "project"), { recursive: true });
    const installation = await provider.runtimeInstallation!(active);
    const docker = new DockerRuntime((args, opts) => runDockerCommand("docker", args, opts));
    const image = await docker.prepare(PINNED_NODE_IMAGE, [], active, undefined, undefined, installation);
    const launch = [
      'import { selectedCli } from "./runtimes/shared/assets/selected-cli.mjs";',
      'import { execFileSync } from "node:child_process";',
      'import { existsSync } from "node:fs";',
      'if (existsSync("source/compile.cjs")) throw Error("unexpected source file");',
      'const { executable, prefix } = selectedCli(process.cwd(), "");',
      'process.stdout.write(execFileSync(executable, prefix));',
    ].join("\n");
    const result = await runDockerCommand("docker", ["run", "--rm", "--network", "none", "--user", "1000:1000",
      "--workdir", "/opt/evaluator-agent", "--entrypoint", "/usr/local/bin/node", image.image, "--input-type=module", "-e", launch],
    { signal: active });
    expect(result.stdout.trim()).toBe("compiled");
  } finally { await provider.dispose(); await prepared.dispose(); }
}, 210_000);

test.skipIf(process.platform === "win32")("local Qwen script symlinks round-trip through the SDK", async () => {
  const root = await workspace();
  const cli = join(root, "project/qwen.py");
  await writeFile(cli, "#!/usr/bin/env python3\nprint('ok')\n", { mode: 0o755 });
  await symlink(cli, join(root, "qwen"));
  const saved = process.env.PATH;
  try {
    process.env.PATH = root;
    const { config: source } = await inspectHarnessRuntime({
      solver: { name: "qwencode", config: { runtime: { source: "local" } } }, directory: root, signal,
    });
    expect(source).toEqual({ path: await realpath(cli) });
    if (typeof source.path !== "string") throw Error("Expected script path");
    expect(await discoverNativeSolver("qwencode", { path: source.path }, root, {}, "local"))
      .toMatchObject({ kind: "custom", entry: "qwen.py", singleFile: true, interpreter: "python3" });
  } finally { process.env.PATH = saved; }
});

test("explicit shebang entry without a frozen interpreter is limited", async () => {
  const root = await workspace();
  await writeFile(join(root, "project/agent.py"), "#!/usr/bin/env python3\nprint('ok')\n", { mode: 0o755 });
  const provider = select("claudecode", root, { path: "project", entry: { executable: "agent.py", args: [] } });
  try {
    expect(await provider.provenance!(signal)).toMatchObject({ runtimeReproducibility: "limited" });
  } finally { await provider.dispose(); }
});

test.skipIf(spawnSync(process.platform === "win32" ? "python" : "python3", ["--version"]).status !== 0)(
  "ZCode launches the Python entry and fixed arguments used by its probe", async () => {
    const root = await workspace();
    await writeFile(join(root, "project/zcli.py"), [
      "import sys", "assert sys.argv[1] == 'wrapper'",
      "if '--version' in sys.argv: print('1.2.3')",
      "elif '--help' in sys.argv: print('--prompt --json --mode')",
      "else: print(sys.argv[-1])",
    ].join("\n"));
    const executable = process.platform === "win32" ? "python" : "python3";
    const provider = select("zcode", root, { path: "project", entry: { executable, args: ["zcli.py", "wrapper"] } });
    try {
      const prepared = await prepareLocalRuntime(await provider.runtimeInstallation!(signal), join(root, "cache"), signal);
      const output = execFileSync(process.execPath, [join(prepared.root, "cli.mjs"), "unused", "--json"], {
        input: JSON.stringify({ prompt: "fixture", attachmentPaths: [] }), encoding: "utf8", timeout: 10000,
      });
      expect(output.trim()).toBe("--prompt=fixture");
    } finally { await provider.dispose(); }
  }, 30_000);
