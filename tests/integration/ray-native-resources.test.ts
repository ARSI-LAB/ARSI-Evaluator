import { createReadStream } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { expect, test, vi } from "vitest";
import { stringify } from "yaml";
import { loadConfig } from "../../src/application/config.js";
import { diagnose } from "../../src/application/diagnostics/doctor.js";
import { createPluginRuntime } from "../../src/application/plugins/create-components.js";
import { openPluginRegistry, type PluginRegistry } from "../../src/application/plugins/open-registry.js";
import { RayJobsDeployment } from "../../src/application/ray/deployment.js";
import * as managedLocal from "../../src/application/ray/managed-local.js";
import { parseJobsConfig } from "../../src/config/jobs.js";
import type { LoadedConfig } from "../../src/config/loaded.js";
import { assertJsonValue } from "../../src/core/validation/input.js";
import { boundEnginePath, boundResourcePath } from "../../src/domains/harness/solvers/runtime-resources.js";
import { JobsClient } from "../../src/infrastructure/ray/jobs-client.js";
import {
  copyRuntimeArchive, prepareRaySolverRuntime, projectSolverRuntime, receiveRuntimeArchive,
} from "../../src/infrastructure/ray/solver-runtime-input.js";
import { frozenSource } from "../../src/runtimes/shared/latest.js";
import { CODEX_VERSION } from "../../src/runtimes/codex/runtime.js";
import { DSH_VERSION } from "../../src/runtimes/dsh/runtime.js";
import { PI_VERSION } from "../../src/runtimes/pi/runtime.js";
import { inspectResources } from "../../src/domains/harness/solvers/capabilities.js";

const skill = "---\nname: check\ndescription: Verify the answer\n---\nCheck the units.\n";
const signal = new AbortController().signal;

// Exercise the deployment path with the network and cluster process replaced at their boundaries.
async function dispatch(loaded: LoadedConfig, root: string, registry: PluginRegistry) {
  const runtime = createPluginRuntime(loaded, root);
  if (loaded.experiment.components.solver?.name === "jiuwenswarm") {
    vi.spyOn(runtime.network, "fetch").mockResolvedValue(new Response(
      '<a href="release">workswarm-0.2.13-py3-none-any.whl</a>',
    ));
  }
  const { kind: _kind, ...connection } = loaded.deployment!;
  const jobs = parseJobsConfig({ ...connection, ...loaded.experiment.scheduler.config });
  const deployment = new RayJobsDeployment(jobs, runtime,
    (role, name) => registry.ctx.evaluator.configTransport(role, name));
  const client = new JobsClient(jobs.endpoint, Buffer.alloc(0), "fixture");
  const ensure = vi.spyOn(managedLocal, "ensureManagedLocalCluster").mockResolvedValue(undefined);
  vi.spyOn(JobsClient, "create").mockResolvedValue(client);
  const upload = vi.spyOn(client, "uploadSolverRuntime").mockImplementation(async ({ file, digest }, signal) => {
    await receiveRuntimeArchive(join(root, "gateway"), digest, createReadStream(file), signal);
  });
  const calls = vi.spyOn(client, "call").mockResolvedValue({
    status: "ready", unitIds: [], readyUnitIds: [], failures: [], preparationRounds: [], placements: [], durationMs: 1,
  });
  vi.spyOn(client, "attach").mockResolvedValue(0);
  try {
    assertJsonValue(loaded.experiment);
    await deployment.warmupExperiment(loaded.experiment, registry.pluginVersions, { signal, log() {} });
    expect(ensure).toHaveBeenCalledOnce();
    expect(upload).toHaveBeenCalledOnce();
    const { entry, digest } = upload.mock.calls[0]![0];
    expect(calls.mock.calls[0]?.[1]).toMatchObject({
      solverRuntime: { entry, digest },
      config: { components: { solver: { config: { resources: { path: "runtime/resources" } } } } },
    });
    const file = join(root, "gateway", digest + ".tar.gz");
    const extracted = await copyRuntimeArchive(file, join(root, "worker"), digest, signal);
    return { entry, digest, file, path: join(extracted, entry) };
  } finally {
    vi.restoreAllMocks();
    await runtime.network.dispose();
  }
}

test.each([
  ["codex", CODEX_VERSION],
  ["dsh", DSH_VERSION],
  ["pi", PI_VERSION],
  ["simpleagent", PI_VERSION],
  ["jiuwenswarm", undefined],
] as const)("managed Ray distributes %s resources without a shared playbook directory", async (name, version) => {
  const registry = await openPluginRegistry();
  const root = await mkdtemp(join(tmpdir(), "ray-resource-"));
  try {
    const path = join(root, "experiment.yaml");
    const source = join(root, "my native files", "skills", "check", "SKILL.md");
    await mkdir(dirname(source), { recursive: true });
    await writeFile(source, skill);
    const resources = name === "codex" ? { skills: ["./my native files/skills/check"] }
      : { path: name === "dsh" ? "./my native files" : join(root, "my native files") };
    await writeFile(path, stringify({
      services: { default: { model: "fixture", base_url: "https://fixture.invalid", api_key: "${FIXTURE_KEY}" } },
      benchmark: "deepswe", scheduler: { name: "ray" },
      evaluation: { solver: { name, config: { resources, ...(version ? { runtime: { version } } : {}) } } },
    }));
    const loaded = await loadConfig(path, {}, { FIXTURE_KEY: "fixture" }, { registry });
    expect(loaded.deployment).toMatchObject({ managedLocal: true });
    const solver = loaded.experiment.components.solver!;
    const configured = (solver.config.resources as { path: string }).path;
    if (name === "codex") expect(isAbsolute(configured)).toBe(true);
    const binding = await dispatch(loaded, root, registry);
    await writeFile(source, "changed after dispatch");
    const target = boundResourcePath(binding, "runtime/resources", "unrelated-worker-directory");
    expect(await readFile(join(target, "skills/check/SKILL.md"), "utf8")).toBe(skill);
    const engine = boundEnginePath(binding);
    if (name === "dsh") {
      expect(await readFile(join(engine!, "package.json"), "utf8")).toContain("@deepseek-ai/dsh");
    } else if (name === "jiuwenswarm") {
      expect(await frozenSource(undefined, engine, name)).toEqual({ version: "0.2.13", requested: "latest" });
    }
  } finally {
    await registry.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("Jobs diagnostics check native resource paths on the submitting host", async () => {
  const registry = await openPluginRegistry();
  const root = await mkdtemp(join(tmpdir(), "ray-doctor-"));
  try {
    const path = join(root, "experiment.yaml");
    await writeFile(path, stringify({
      services: { default: { model: "fixture", base_url: "https://fixture.invalid", api_key: "${FIXTURE_KEY}" } },
      benchmark: "deepswe", scheduler: { name: "ray" },
      evaluation: { solver: { name: "dsh", config: { resources: { path: "./native" } } } },
    }));
    const loaded = await loadConfig(path, {}, { FIXTURE_KEY: "fixture" }, { registry });
    // Avoid contacting a real gateway. Its credentials and TLS are checked independently.
    loaded.deployment!.caFile = join(root, "unused.pem");
    const check = async () => (await diagnose(loaded, path, signal, registry))
      .find(item => item.name === "Solver resources");
    expect(await check()).toMatchObject({ status: "failed" });
    await mkdir(join(root, "native", "skills", "check"), { recursive: true });
    await writeFile(join(root, "native", "skills", "check", "SKILL.md"), skill);
    expect(await check()).toMatchObject({ status: "passed" });
  } finally {
    await registry.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("projecting SimpleAgent resources keeps the selected settings and web tools", () => {
  const resources = { path: resolve("my extensions"), settings: { version: 1 }, webFetchTools: ["fetch"] };
  const solver = { name: "simpleagent", config: { resources } };
  const wire = projectSolverRuntime(solver, { digest: "a".repeat(64), entry: "runtime/engine/runtime" });
  expect(wire.config.resources).toEqual({ ...resources, path: "runtime/resources" });
  expect(resources.path).toBe(resolve("my extensions"));
});

test.skipIf(process.platform === "win32")("native executable bits change identity and survive Ray extraction", async () => {
  const registry = await openPluginRegistry();
  const root = await mkdtemp(join(tmpdir(), "native-executable-"));
  try {
    const script = join(root, "skills", "check", "run.sh");
    await mkdir(dirname(script), { recursive: true });
    await writeFile(join(dirname(script), "SKILL.md"), skill);
    await writeFile(script, "#!/bin/sh\nexit 0\n", { mode: 0o600 });
    const before = await inspectResources(root, "jiuwenswarm");
    await chmod(script, 0o700);
    await expect(inspectResources(root, "jiuwenswarm", before.digest)).rejects.toThrow(/digest changed/);
    const after = await inspectResources(root, "jiuwenswarm");
    const prepared = await prepareRaySolverRuntime({ name: "jiuwenswarm", config: { runtime: { version: "0.2.11" }, resources: { path: root } } },
      "docker", root, (_, id) => registry.ctx.evaluator.configTransport("component/harness/solver", id), signal);
    if (!prepared) throw new Error("No runtime archive");
    try {
      const resources = boundResourcePath(prepared.binding, "runtime/resources", root);
      await expect(inspectResources(resources, "jiuwenswarm", after.digest)).resolves.toEqual(after);
    } finally {
      await prepared.dispose();
    }
  } finally {
    await registry.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
