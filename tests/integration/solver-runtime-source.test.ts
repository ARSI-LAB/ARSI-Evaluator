import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { stringify } from "yaml";
import { runCli } from "../../src/cli/main.js";
import type { PluginFactoryContext } from "../../src/core/contracts/plugin.js";
import type { Solver } from "../../src/core/contracts/solver.js";
import { assertResumeSolverProvenance, assertSolverProvenance } from "../../src/core/results/solver-provenance.js";
import { runDockerCommand } from "../../src/infrastructure/containers/command.js";
import { DockerRuntime } from "../../src/infrastructure/containers/runtime.js";
import { PINNED_NODE_IMAGE, type DockerCommand } from "../../src/infrastructure/containers/runtime-contract.js";
import { copyRuntimeArchive, prepareRaySolverRuntime, readRunSolverRuntime, receiveRuntimeArchive, retainRunSolverRuntime, runtimeArchivePath,
  solverRuntimeReference, stageSolverRuntime } from "../../src/infrastructure/ray/solver-runtime-input.js";
import { prepareLocalRuntime, runRuntimeCommand } from "../../src/infrastructure/runtime-installation/install.js";
import { TransferClient } from "../../src/infrastructure/transfer/client.js";
import { startTransferReceiver } from "../../src/infrastructure/transfer/https.js";
import { BundleHarnessSelection, bundleRuntimeInput, discoverBundleHarness, inspectBundleHarness } from "../../src/runtimes/agentbundle/harness-source.js";
import { codexRuntimeInstallation } from "../../src/runtimes/codex/runtime.js";
import { inspectPiSdk, PiSdkSelection } from "../../src/runtimes/pi/sdk-source.js";
import { nativeCodeInstallation } from "../../src/runtimes/shared/native-code-runtime.js";
import { discoverNativeSolver, nativeRuntimeInput, selectNativeRuntime } from "../../src/runtimes/shared/native-solver-source.js";
import { parseRuntimeSource } from "../../src/runtimes/shared/runtime-source.js";
import { createGatewayCertificate } from "../fixtures/ray/gateway-certificate.js";

const roots: string[] = [];
const signal = new AbortController().signal;
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "evaluator-solver-source-"));
  roots.push(root);
  const candidate = join(root, "candidate");
  await mkdir(join(candidate, "bin"), { recursive: true });
  await writeFile(join(candidate, "package.json"), JSON.stringify({ name: "@openai/codex", version: "0.167.0", bin: { codex: "./bin/codex.js" } }));
  await writeFile(join(candidate, "bin", "codex.js"), [
    'if (process.argv.includes("--version")) console.log("codex-cli 0.167.0");',
    'else if (process.argv.includes("--help")) console.log("--json --ephemeral");',
    'else if (process.argv.includes("mcp")) console.log("[]");',
    'else console.log("modified runtime");',
  ].join("\n"));
  return root;
}

function select(root: string, mode: "local" | "docker", source: NonNullable<ReturnType<typeof parseRuntimeSource>>,
  runtimeInstallation: NonNullable<Solver["runtimeInstallation"]> = codexRuntimeInstallation) {
  const context: PluginFactoryContext = {
    environmentName: mode, configDirectory: root, services: {}, resolvePath: path => join(root, path),
  };
  const solver: Solver = {
    requirements: () => [],
    runtimeInstallation,
    async solve() { throw new Error("this test prepares the CLI without calling a model"); },
  };
  const dispose = selectNativeRuntime("codex", solver, source, context, {});
  return { solver, dispose };
}

test("inspect resolves configured sources offline and rejects an unrecognized path", async () => {
  const root = await fixture();
  const yaml = join(root, "experiment.yaml");
  const stdout: string[] = [];
  const stderr: string[] = [];
  const cli = { out: (line: string) => stdout.push(line), error: (line: string) => stderr.push(line) };
  const write = (runtime: unknown) => writeFile(yaml, stringify({
    services: { default: { model: "fixture", base_url: "https://model.invalid/v1", api_key: "${UNSET_SOLVER_RUNTIME_TEST_KEY}" } },
    benchmark: { name: "terminalbench", solver: { name: "codex", config: { runtime } } },
    environment: { name: "docker", config: { dockerExecutable: "absent-docker-fixture", platform: "linux/amd64" } },
  }));
  await write({ path: "./candidate" });
  expect(await runCli(["inspect", yaml], cli)).toBe(0);
  expect(JSON.parse(stdout.at(-1)!).solverRuntime).toMatchObject({
    solver: "codex", harness: "codex", source: "path", version: "0.167.0", kind: "package",
    status: "recognized", platform: "linux/amd64",
  });
  await write({ version: "0.166.0" });
  expect(await runCli(["inspect", yaml], cli)).toBe(0);
  expect(JSON.parse(stdout.at(-1)!).solverRuntime).toMatchObject({ source: "version", version: "0.166.0" });
  await write({ path: "./missing" });
  expect(await runCli(["inspect", yaml], cli)).toBe(2);
  expect(JSON.parse(stdout.at(-1)!).solverRuntime).toMatchObject({ status: "unavailable", diagnostic: expect.stringContaining("not readable") });
  await write({ source: "local", path: "./candidate" });
  expect(await runCli(["inspect", yaml], cli)).toBe(2);
  expect(stderr.join("\n")).toContain("select exactly one");
});

test.each([
  "codex", "claudecode", "codebuddy", "qwencode", "kimicode", "minimaxcode", "opencode", "zcode", "trae",
])("inspect recognizes the default %s independently of Docker and credentials", async name => {
  const root = await fixture();
  const yaml = join(root, "experiment.yaml");
  const stdout: string[] = [];
  await writeFile(yaml, stringify({
    services: { default: { model: "fixture", base_url: "https://model.invalid/v1", api_key: "${UNSET_SOLVER_RUNTIME_TEST_KEY}" } },
    benchmark: { name: "terminalbench", solver: name },
    environment: { name: "docker", config: { dockerExecutable: "absent-docker-fixture", platform: "linux/amd64" } },
  }));
  expect(await runCli(["inspect", yaml], { out: line => stdout.push(line), error: () => {} })).toBe(0);
  expect(JSON.parse(stdout.at(-1)!).solverRuntime).toMatchObject({
    solver: name, harness: name, source: "default", kind: "managed", status: "recognized", version: expect.any(String),
  });
});

test("inspect rejects a native Linux arm64 candidate for an explicit Linux amd64 experiment", async () => {
  const root = await fixture();
  const elf = Buffer.alloc(64);
  elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]);
  elf.writeUInt16LE(183, 18);
  await writeFile(join(root, "native-codex"), elf);
  const yaml = join(root, "experiment.yaml");
  await writeFile(yaml, stringify({
    services: { default: { model: "fixture", base_url: "https://model.invalid/v1", api_key: "${UNSET_SOLVER_RUNTIME_TEST_KEY}" } },
    benchmark: { name: "terminalbench", solver: { name: "codex", config: { runtime: { path: "./native-codex" } } } },
    environment: { name: "docker", config: { platform: "linux/amd64" } },
  }));
  const stdout: string[] = [];
  expect(await runCli(["inspect", yaml], { out: line => stdout.push(line), error: () => {} })).toBe(2);
  expect(JSON.parse(stdout.at(-1)!).solverRuntime).toMatchObject({
    status: "unavailable", diagnostic: expect.stringMatching(/linux\/arm64.*linux\/amd64/u),
  });
});

test("Pi inspection requires the selected package's built export", async () => {
  const root = await fixture();
  await writeFile(join(root, "candidate/package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent",
    version: "1.2.3", exports: { ".": { import: "./dist/index.js" } } }));
  const inspect = () => inspectPiSdk({ path: "candidate" }, root, {});
  expect(await inspect()).toMatchObject({ status: "unavailable", diagnostic: expect.stringContaining("missing its built JavaScript entry") });
  await mkdir(join(root, "candidate/dist"));
  await writeFile(join(root, "candidate/dist/index.js"), "export {};");
  expect(await inspect()).toMatchObject({ status: "recognized", version: "1.2.3", kind: "package" });
});

test("ZCode discovers a built CommonJS entry and requires its provider resources", async () => {
  const root = await fixture();
  const candidate = join(root, "candidate");
  const entry = join(candidate, "zcode.cjs");
  await writeFile(entry, "console.log('0.17.1');");
  const detect = () => discoverNativeSolver("zcode", { path: entry }, root, {}, "local");
  await expect(detect()).rejects.toThrow(/provider\/zcode-builtin\.json/u);
  await mkdir(join(candidate, "provider"));
  await writeFile(join(candidate, "provider/zcode-builtin.json"), "{}");
  await expect(detect()).resolves.toMatchObject({ kind: "package", entry: "zcode.cjs" });
});

test("Hermes recognizes the release stamped onto a checkout with placeholder project metadata", async () => {
  const root = await fixture();
  const candidate = join(root, "candidate");
  await writeFile(join(candidate, "pyproject.toml"), '[project]\nname = "hermes-agent"\nversion = "0.0.0"\n');
  await mkdir(join(candidate, "scripts"));
  await writeFile(join(candidate, "setup-hermes.sh"), "");
  await writeFile(join(candidate, "scripts/run-in-hermes-env"), "");
  const detect = () => discoverBundleHarness("hermes", { path: "candidate" }, root, {});
  await expect(detect()).rejects.toThrow(/install-stamp\.json/u);
  await writeFile(join(candidate, "install-stamp.json"), JSON.stringify({ baseVersion: "0.21.6", displayVersion: "0.21.6" }));
  await expect(detect()).resolves.toMatchObject({ kind: "checkout", version: "0.21.6" });
});

test.each(["package", "checkout"] as const)("DSH multimodal SDK probe resolves from the selected %s", async kind => {
  const root = await fixture();
  const candidate = join(root, "candidate");
  const bundle = join(process.cwd(), "tests/fixtures/agentbundle/dsh-deepswe");
  const version = "0.2.2-rc.1";
  const workspace = kind === "checkout";
  const cli = workspace ? join(candidate, "apps/cli") : candidate;
  const sdkRoot = workspace ? "dsh-candidate/packages/sdk-client" : "dsh-candidate/node_modules/@deepseek-ai/dsh-sdk-client";
  await mkdir(join(cli, "lib"), { recursive: true });
  await writeFile(join(cli, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh", version }));
  await writeFile(join(cli, "lib/bin.js"), `console.log(${JSON.stringify(version)});`);
  if (workspace) {
    await writeFile(join(candidate, "package.json"), JSON.stringify({ packageManager: "pnpm@11.7.0" }));
    await writeFile(join(candidate, "pnpm-lock.yaml"), "");
    await mkdir(join(candidate, "packages/sdk-client"), { recursive: true });
    await writeFile(join(candidate, "packages/sdk-client/package.json"), '{"name":"@deepseek-ai/dsh-sdk-client"}');
  }
  const selected = new BundleHarnessSelection({ path: "candidate" }, root, "local");
  try {
    const { installation, dshSdkBase } = await selected.get({ name: "dsh", versionRange: version }, bundle, signal);
    expect(dshSdkBase).toBe(workspace ? `${sdkRoot}/package.json` : "dsh-candidate/package.json");
    if (!workspace) expect(installation.commands[0]?.args).toContain(`@deepseek-ai/dsh-sdk-client@${version}`);
    const runner = installation.files.find(file => file.target === "dsh-multimodal-runner.mjs")!;
    const probe = installation.probes.find(probe => probe.args.includes("--probe"))!;
    await writeFile(join(root, runner.target), await readFile(runner.source));
    const llmRoot = workspace ? `${sdkRoot}/node_modules/@deepseek-ai/dsh-llm` : "dsh-candidate/node_modules/@deepseek-ai/dsh-llm";
    for (const [path, name, exports, code] of [
      [sdkRoot, "@deepseek-ai/dsh-sdk-client", ".", "export class DeepSeekHarness {}"],
      [llmRoot, "@deepseek-ai/dsh-llm", "./assistant-stream", "export function lastAssistantStreamChunk() {}"],
    ] as const) {
      await mkdir(join(root, path), { recursive: true });
      await writeFile(join(root, path, "package.json"), JSON.stringify({ name, exports: { [exports]: "./index.mjs" } }));
      await writeFile(join(root, path, "index.mjs"), code);
    }
    await expect(runRuntimeCommand(probe, root, signal)).resolves.toBeUndefined();
  } finally { await selected.dispose(); }
}, 30_000);

test("JiuwenSwarm refuses an unverified release and uses a Python prerelease checkout across inspection, staging and preparation", async () => {
  const root = await fixture();
  const checkout = join(root, "candidate");
  const bundle = join(process.cwd(), "tests/fixtures/agentbundle/jiuwenswarm");
  const cli = join(checkout, "jiuwenswarm/channels/process_cli");
  const bin = join(checkout, ".venv", process.platform === "win32" ? "Scripts" : "bin");
  for (const directory of [cli, bin, join(checkout, ".evaluator-jiuwen-wheels")]) await mkdir(directory, { recursive: true });
  await writeFile(join(checkout, "pyproject.toml"), '[project]\nname = "workswarm"\nversion = "0.2.5.beta1"\n');
  await writeFile(join(cli, "main.py"), "");
  for (const directory of ["jiuwenswarm/runtime/session", "jiuwenswarm/server/runtime/session", "sessions"]) {
    await mkdir(join(checkout, directory), { recursive: true });
    await writeFile(join(checkout, directory, "__init__.py"), "");
  }
  for (const name of process.platform === "win32" ? ["jiuwenswarm-process.exe", "python.exe"] : ["jiuwenswarm-process", "python"]) {
    const executable = join(bin, name);
    await writeFile(executable, "");
    await chmod(executable, 0o755);
  }
  for (const distribution of ["openjiuwen", "intelli_router"])
    await writeFile(join(checkout, `.evaluator-jiuwen-wheels/${distribution}-1.0.0-py3-none-any.whl`), "");
  vi.stubEnv("JIUWENSWARM_CHECKOUT", checkout);
  const harness = { name: "jiuwenswarm", versionRange: ">=0.2,<0.3" };
  for (const environment of ["local", "docker"]) {
    const source = { version: "0.2.5" };
    const rejected = new BundleHarnessSelection(source, root, environment);
    try {
      await expect(inspectBundleHarness(bundle, source, root, process.env, environment, signal)).resolves.toMatchObject({
        status: "unavailable", diagnostic: expect.stringContaining("no verified release"),
      });
      await expect(rejected.get(harness, bundle, signal)).rejects.toThrow("no verified release");
    } finally { await rejected.dispose(); }
  }
  for (const source of [{ path: "candidate" }, { source: "local" as const }]) {
    await expect(inspectBundleHarness(bundle, source, root, process.env, "local", signal)).resolves.toMatchObject({
      status: "recognized", version: "0.2.5b1",
    });
    const input = await bundleRuntimeInput(bundle, source, root, signal);
    expect(input?.files.map(file => file.target)).toEqual(expect.arrayContaining([
      "runtime/jiuwenswarm/channels/process_cli/main.py", "runtime/.evaluator-jiuwen-wheels/openjiuwen-1.0.0-py3-none-any.whl",
      "runtime/jiuwenswarm/runtime/session/__init__.py", "runtime/jiuwenswarm/server/runtime/session/__init__.py",
    ]));
    expect(input?.files.some(file => /\/(?:\.venv|sessions)\//u.test(file.target))).toBe(false);
    const selected = new BundleHarnessSelection(source, root, "local");
    try {
      const prepared = await selected.get(harness, bundle, signal);
      expect(prepared.version).toBe("0.2.5");
      expect(prepared.distributionVersion).toBe("0.2.5b1");
      expect(prepared.installation.probes.some(probe => probe.args.at(-1) === "0.2.5b1")).toBe(true);
      expect(prepared.installation.probes.at(-1)?.env?.PYTHONPATH).toBe("{root}/jiuwenswarm-candidate");
      expect(prepared.installation.files.map(file => file.target)).toContain("jiuwenswarm-candidate/jiuwenswarm/runtime/session/__init__.py");
    } finally { await selected.dispose(); }
  }
}, 30_000);

test("a changed Evaluator launcher preserves selected-runtime resume, while worker and legacy checks retain recipe validation", async () => {
  const root = await fixture();
  const launcher = join(root, "launcher.mjs");
  const runtimeInstallation = async (active: AbortSignal) => {
    const base = await codexRuntimeInstallation(active);
    return { ...base, files: [...base.files, { source: launcher, target: "test-launcher.mjs" }] };
  };
  const original = select(root, "local", { path: "candidate" }, runtimeInstallation);
  const updated = select(root, "local", { path: "candidate" }, runtimeInstallation);
  try {
    await writeFile(launcher, "export const launcher = 1;");
    const locked = await original.solver.provenance!(signal);
    const { runtimeSourceContent: _content, ...legacy } = locked;
    expect(() => assertResumeSolverProvenance(legacy, locked)).not.toThrow();
    await writeFile(launcher, "export const launcher = 2;");
    const actual = await updated.solver.provenance!(signal);
    expect(actual.runtimeContent).not.toBe(locked.runtimeContent);
    expect(actual.runtimeSourceContent).toBe(locked.runtimeSourceContent);
    expect(() => assertResumeSolverProvenance(locked, actual)).not.toThrow();
    expect(() => assertResumeSolverProvenance(legacy, actual)).toThrow("SOURCE_CHANGED");
    expect(() => assertSolverProvenance(locked, actual)).toThrow("SOURCE_CHANGED");
  } finally { await Promise.all([original.dispose(), updated.dispose()]); }
});

test("Pi managed SDK provenance uses its locked dependencies independently of the recipe", async () => {
  const root = await fixture();
  const sdk = "@earendil-works/pi-coding-agent";
  const manifest = join(root, "package.json");
  const lock = join(root, "package-lock.json");
  await writeFile(manifest, JSON.stringify({ dependencies: { [sdk]: "1.1.0" } }));
  const writeLock = (integrity: string, dependency: string, other: string) => writeFile(lock, JSON.stringify({
    packages: {
      [`node_modules/${sdk}`]: { integrity, dependencies: { "sdk-dependency": "^1.0.0" } },
      "node_modules/sdk-dependency": { version: dependency },
      "node_modules/evaluator-dependency": { integrity: other },
    },
  }));
  const get = async (id: string) => {
    const selected = new PiSdkSelection({ version: "1.1.0" }, root);
    try {
      return await selected.get({ id, files: [{ source: manifest, target: "package.json" }, { source: lock, target: "package-lock.json" }],
        commands: [], probes: [] }, signal);
    } finally { await selected.dispose(); }
  };
  await writeLock("sha512-sdk", "1.0.0", "sha512-other");
  const first = await get("evaluator-first");
  await writeLock("sha512-sdk", "1.0.0", "sha512-updated");
  const next = await get("evaluator-next");
  expect(next.identity).not.toBe(first.identity);
  expect(next.sourceIdentity).toBe(first.sourceIdentity);
  await writeLock("sha512-sdk", "1.1.0", "sha512-updated");
  expect((await get("evaluator-next")).sourceIdentity).not.toBe(first.sourceIdentity);
  await writeLock("sha512-changed-sdk", "1.0.0", "sha512-updated");
  expect((await get("evaluator-next")).sourceIdentity).not.toBe(first.sourceIdentity);
});

test("a local candidate is snapshotted and a same-version byte change gets a new identity", async () => {
  const root = await fixture();
  const npm = join(root, "node_modules", "@openai");
  await mkdir(npm, { recursive: true });
  await rename(join(root, "candidate"), join(npm, "codex"));
  await writeFile(join(root, process.platform === "win32" ? "codex.cmd" : "codex"), "fixture npm shim");
  vi.stubEnv("PATH", [root, process.env.PATH].join(delimiter));
  const original = select(root, "local", { source: "local" });
  try {
    const locked = await original.solver.provenance!(signal);
    await appendFile(join(npm, "codex", "bin", "codex.js"), '\n// Candidate changed\n');
    const installation = await original.solver.runtimeInstallation!(signal);
    const prepared = await prepareLocalRuntime(installation, join(root, "cache"), signal);
    const entry = JSON.parse(await readFile(join(prepared.root, "selected-cli.json"), "utf8")).entry;
    expect(await readFile(join(prepared.root, entry), "utf8")).not.toContain("Candidate changed");
    const updated = select(root, "local", { source: "local" });
    try {
      const newIdentity = await updated.solver.provenance!(signal);
      expect(newIdentity.harnessVersion).toBe(locked.harnessVersion);
      expect(newIdentity.runtimeContent).not.toBe(locked.runtimeContent);
      expect(() => assertResumeSolverProvenance(locked, newIdentity)).toThrow("SOURCE_CHANGED");
    } finally { await updated.dispose(); }
  } finally { await original.dispose(); }
});

test("Ray snapshot moves the actual selected files, leaves credentials out and rejects a changed archive", async () => {
  const root = await fixture();
  await writeFile(join(root, "candidate", ".env"), "SECRET=do-not-stage");
  const selection = { name: "codex", config: { runtime: { path: "candidate" } } };
  const lookup = () => ({ solverRuntimeInput: (config: Record<string, unknown>, directory: string, active: AbortSignal) =>
    nativeRuntimeInput("codex", parseRuntimeSource(config.runtime), directory, active) });
  const payload = (await stageSolverRuntime(selection, "docker", root, lookup, signal))!;
  const second = (await stageSolverRuntime(selection, "docker", root, lookup, signal))!;
  try {
    expect(second.digest).toBe(payload.digest);
    const reference = solverRuntimeReference({ ...selection, config: { runtime: { path: `.solver-runtime/${payload.digest}/${payload.entry}` } } });
    expect(reference).toEqual({ digest: payload.digest, entry: "runtime" });
    const bytes = await readFile(payload.file);
    const upload = new AbortController();
    async function* interruptedUpload() {
      yield bytes.subarray(0, 10);
      upload.abort();
      yield bytes.subarray(10);
    }
    const inbox = join(root, "inbox");
    await expect(receiveRuntimeArchive(inbox, payload.digest, interruptedUpload(), upload.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(await readdir(inbox)).toEqual([]);
    const archive = await receiveRuntimeArchive(inbox, payload.digest, (async function* () { yield bytes; })(), signal);
    expect(archive).toBe(runtimeArchivePath(inbox, payload.digest));
    const node = join(root, "node-cache");
    const prepare = () => copyRuntimeArchive(archive, node, payload.digest, signal);
    const [first, concurrent] = await Promise.all([prepare(), prepare()]);
    expect(first).toBe(concurrent);
    expect(await readFile(join(first, "runtime/bin/codex.js"), "utf8")).toContain("modified runtime");
    await expect(readFile(join(first, "runtime/.env"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    const run = join(root, "run");
    await retainRunSolverRuntime(run, payload, signal);
    await appendFile(join(root, "candidate/bin/codex.js"), "\n// changed after the run");
    const saved = await readRunSolverRuntime(run, signal);
    expect(saved?.digest).toBe(payload.digest);
    expect(await readFile(join(saved!.path, "bin/codex.js"), "utf8")).not.toContain("changed after the run");
    await expect(prepareRaySolverRuntime(selection, "docker", root, lookup, signal, run)).rejects.toMatchObject({ code: "SOURCE_CHANGED" });
    await appendFile(archive, "changed");
    await expect(copyRuntimeArchive(archive, join(root, "new-node"), payload.digest, signal)).rejects.toMatchObject({ code: "SOURCE_CHANGED" });
  } finally { await Promise.all([second.dispose(), payload.dispose()]); }
});

test.skipIf(spawnSync("openssl", ["version"], { windowsHide: true }).status !== 0)(
  "Ray worker receives its selected runtime over the authenticated collector", async () => {
    const root = await fixture();
    const security = join(root, "security");
    await mkdir(security);
    await createGatewayCertificate(security);
    const token = randomUUID() + randomUUID();
    const ca = await readFile(join(security, "cert.pem"));
    const selection = { name: "codex", config: { runtime: { path: "candidate" } } };
    const payload = (await stageSolverRuntime(selection, "docker", root, () => ({ solverRuntimeInput: (config, directory, active) =>
      nativeRuntimeInput("codex", parseRuntimeSource(config.runtime), directory, active) }), signal))!;
    const server = await startTransferReceiver({ cert: ca, key: await readFile(join(security, "key.pem")), token, solverRuntime: payload });
    try {
      const rejected = new TransferClient({ endpoint: server.url, token: token + "wrong", ca });
      await expect(rejected.solverRuntime(join(root, "denied-cache"), payload.digest, signal)).rejects.toMatchObject({ status: 401 });
      const client = new TransferClient({ endpoint: server.url, token, ca });
      const node = await client.solverRuntime(join(root, "worker-cache"), payload.digest, signal);
      expect(await readFile(join(node, "runtime/bin/codex.js"), "utf8")).toContain("modified runtime");
    } finally { await server.close(); await payload.dispose(); }
  },
);

test.skipIf(process.env.EVALUATOR_TEST_DOCKER !== "1")("Docker executes the selected package as the image user", async () => {
  const root = await fixture();
  const active = AbortSignal.timeout(180_000);
  const configuredVersion = process.env.EVALUATOR_TEST_SOLVER_RELEASE;
  const selected = select(root, "docker", configuredVersion ? { version: configuredVersion } : { path: "candidate" });
  const images: string[] = [];
  const command: DockerCommand = (args, options) => {
    if (args[0] === "build") images.push(args[args.indexOf("--tag") + 1]!);
    return runDockerCommand("docker", args, options);
  };
  try {
    const installation = await selected.solver.runtimeInstallation!(active);
    if (configuredVersion) {
      const again = select(root, "docker", { version: configuredVersion });
      try { expect(await again.solver.provenance!(active)).toEqual(await selected.solver.provenance!(active)); }
      finally { await again.dispose(); }
    }
    const docker = new DockerRuntime(command);
    const prepared = await docker.prepare(PINNED_NODE_IMAGE, [], active, undefined, undefined, installation);
    const launch = [
      'import { selectedCli } from "./runtimes/shared/assets/selected-cli.mjs";',
      'import { execFileSync } from "node:child_process";',
      'const { executable, prefix } = selectedCli(process.cwd(), "/opt/evaluator-agent/node_modules/@openai/codex/bin/codex.js");',
      'if (process.getuid() !== 1000) throw Error("unexpected task user");',
      `process.stdout.write(execFileSync(executable, [...prefix${configuredVersion ? ', "--version"' : ""}]));`,
    ].join("\n");
    const result = await command(["run", "--rm", "--network", "none", "--user", "1000:1000", "--workdir", "/opt/evaluator-agent",
      "--entrypoint", "/usr/local/bin/node", prepared.image, "--input-type=module", "-e", launch], { signal: active });
    expect(result.stdout.trim()).toBe(configuredVersion ? `codex-cli ${configuredVersion}` : "modified runtime");
  } finally { await selected.dispose(); }
}, 210_000);

test.skipIf(process.env.EVALUATOR_TEST_DOCKER !== "1")("Docker builds the current contents of a Qwen workspace and reuses its image", async () => {
  const root = await fixture();
  const active = AbortSignal.timeout(180_000);
  const workspace = join(root, "qwen");
  await mkdir(join(workspace, "packages/cli"), { recursive: true });
  await writeFile(join(workspace, "package.json"), JSON.stringify({
    name: "@qwen-code/qwen-code", version: "1.0.0",
    scripts: { build: 'node -e "require(\'node:fs\').mkdirSync(\'dist\', {recursive:true})"',
      bundle: 'node -e "require(\'node:fs\').copyFileSync(\'candidate.cjs\', \'dist/cli.js\')"' },
  }));
  await writeFile(join(workspace, "package-lock.json"), JSON.stringify({
    name: "@qwen-code/qwen-code", version: "1.0.0", lockfileVersion: 3,
    packages: { "": { name: "@qwen-code/qwen-code", version: "1.0.0" } },
  }));
  await writeFile(join(workspace, "packages/cli/package.json"), JSON.stringify({ name: "@qwen-code/qwen-code", version: "1.0.0" }));
  await writeFile(join(workspace, "candidate.cjs"), [
    'if (process.argv.includes("--version")) console.log("1.0.0");',
    'else if (process.argv.includes("--help")) console.log("--acp");',
    'else console.log("an uncommitted candidate");',
  ].join("\n"));
  await mkdir(join(workspace, "dist"));
  await writeFile(join(workspace, "dist/cli.js"), "throw Error('stale build');");
  const solver: Solver = { requirements: () => [], runtimeInstallation: input => nativeCodeInstallation("qwencode", input),
    async solve() { throw new Error("not exercised"); } };
  const dispose = selectNativeRuntime("qwencode", solver, { path: "qwen" }, {
    environmentName: "docker", configDirectory: root, services: {}, resolvePath: path => join(root, path),
  }, {});
  const command: DockerCommand = (args, options) => runDockerCommand("docker", args, options);
  try {
    const { dockerPackages, ...installation } = await solver.runtimeInstallation!(active);
    expect(dockerPackages).toContain("git");
    // This minimal workspace has no Git-backed dependencies or scripts.
    const docker = new DockerRuntime(command);
    const image = await docker.prepare(PINNED_NODE_IMAGE, [], active, undefined, undefined, installation);
    const reused = await docker.prepare(PINNED_NODE_IMAGE, [], active, undefined, undefined, installation);
    expect(reused.digest).toBe(image.digest);
    const output = await command(["run", "--rm", "--network", "none", "--entrypoint", "/usr/local/bin/node",
      image.image, "/opt/evaluator-agent/source/dist/cli.js"], { signal: active });
    expect(output.stdout.trim()).toBe("an uncommitted candidate");
  } finally { await dispose(); }
}, 210_000);
