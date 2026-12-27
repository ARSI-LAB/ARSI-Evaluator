import { execFile } from "node:child_process";
import { chmod, copyFile, cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as uvBinary from "../../src/infrastructure/runtime-installation/uv-binary.js";
import {
  DEEPAGENTS_DOCKER_RESOURCES_TARGET,
  DEEPAGENTS_DOCKER_HOME_TARGET,
  DEEPAGENTS_DOCKER_UV_TARGET,
  DEEPAGENTS_VERSION,
  deepagentsDockerRuntimeInstallation,
} from "../../src/runtimes/deepagents/runtime.js";
import { runtimeInventory } from "../../src/infrastructure/runtime-installation/install.js";

const execFileAsync = promisify(execFile);
const fixtureBundle = join(import.meta.dirname, "..", "fixtures", "harness-resources", "deepagents");
const envSnapshot = { ...process.env };

afterEach(() => {
  vi.restoreAllMocks();
  process.env = { ...envSnapshot };
});

const hostUv = await execFileAsync("uv", ["--version"])
  .then(() => true)
  .catch(() => false);

describe("deepagents docker runtime installation", () => {
  it("installs the default graph once across Skill edits and preserves complete custom project inputs", async () => {
    const stage = await mkdtemp(join(tmpdir(), "deepagents-default-"));
    try {
      const signal = new AbortController().signal;
      const uv = join(stage, "uv");
      await writeFile(uv, "fixture uv binary");
      vi.spyOn(uvBinary, "resolveLinuxUvBinary").mockResolvedValue({ path: uv, version: "0.9.9" });
      const graph = join(stage, "graph");
      await cp("src/runtimes/deepagents/assets/default", graph, { recursive: true });
      const first = await deepagentsDockerRuntimeInstallation(graph, signal);
      await mkdir(join(graph, "skills", "demo"), { recursive: true });
      await writeFile(join(graph, "skills", "demo", "SKILL.md"), "candidate");
      const next = await deepagentsDockerRuntimeInstallation(graph, signal);
      expect(next.id).toBe(first.id);
      const inventory = await runtimeInventory(next, "linux/x64", signal);
      expect(inventory.files.some(file => file.target.startsWith("resources/") || file.target.includes("/skills/"))).toBe(false);
      expect(inventory.files.some(file => file.target === "deepagents/project/agent.py")).toBe(true);
      await writeFile(join(graph, "setup.py"), "# custom installer");
      await mkdir(join(graph, ".git"));
      await writeFile(join(graph, ".git", "config"), "ignored");
      const custom = await deepagentsDockerRuntimeInstallation(graph, signal);
      expect(custom.id).not.toBe(first.id);
      expect(custom.files.map(file => file.target)).toContain("resources/setup.py");
      expect(custom.files.some(file => file.target.includes(".git/"))).toBe(false);
      await writeFile(join(graph, "skills", "demo", "SKILL.md"), "updated");
      expect((await deepagentsDockerRuntimeInstallation(graph, signal)).id).not.toBe(custom.id);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }, 30_000);

  it("bakes the bundle, uv binary and CLI assets with build-time venv commands", async () => {
    if (!hostUv) return;
    process.env.UV_BIN = "uv";
    const installation = await deepagentsDockerRuntimeInstallation(fixtureBundle, new AbortController().signal);
    const targets = installation.files.map(file => file.target);
    expect(targets).toContain("deepagents/assets/install.mjs");
    expect(targets).toContain("deepagents/runner.py");
    expect(targets).toEqual(expect.arrayContaining([
      "deepagents/model_usage.py", "deepagents/python-relay.mjs", "deepagents/model-relay.mjs",
    ]));
    expect(targets).toContain("deepagents/constraints.txt");
    expect(targets).toContain(DEEPAGENTS_DOCKER_UV_TARGET);
    expect(targets).toContain(DEEPAGENTS_DOCKER_RESOURCES_TARGET + "/pyproject.toml");
    expect(installation.id.startsWith("deepagents-docker:")).toBe(true);
    const [venv, stage, install, cacheClean] = installation.commands;
    if (!venv || !stage || !install || !cacheClean) throw new Error("expected a staged editable install");
    expect(stage).toMatchObject({
      executable: "cp", args: ["-R", "--", `{root}/${DEEPAGENTS_DOCKER_RESOURCES_TARGET}`, "{root}/deepagents/project"],
    });
    expect(venv).toMatchObject({
      executable: `{root}/${DEEPAGENTS_DOCKER_UV_TARGET}`,
      args: ["venv", "--python", "3.12", `{root}/${DEEPAGENTS_DOCKER_HOME_TARGET}`],
    });
    expect(venv.env).toMatchObject({ UV_PYTHON_INSTALL_DIR: "{root}/uv-python" });
    expect(install?.args).toEqual([
      "pip",
      "install",
      "--python",
      `{root}/${DEEPAGENTS_DOCKER_HOME_TARGET}/bin/python`,
      "-e",
      "{root}/deepagents/project",
    ]);
    expect(install?.env).toMatchObject({ UV_CONSTRAINT: "{root}/deepagents/constraints.txt" });
    expect(cacheClean?.args).toEqual(["cache", "clean"]);
    expect(installation.probes).toHaveLength(3);
    const pin = installation.probes[2];
    expect(pin?.executable).toBe(`{root}/${DEEPAGENTS_DOCKER_HOME_TARGET}/bin/python`);
    expect(pin?.args[1]).toContain("version(\"deepagents\")");
    expect(pin?.args[1]).toContain(JSON.stringify(DEEPAGENTS_VERSION));
  });

  it("derives a stable identity that changes with bundle content", async () => {
    if (!hostUv) return;
    process.env.UV_BIN = "uv";
    const signal = new AbortController().signal;
    const first = await deepagentsDockerRuntimeInstallation(fixtureBundle, signal);
    const second = await deepagentsDockerRuntimeInstallation(fixtureBundle, signal);
    expect(second.id).toBe(first.id);
    const staging = await mkdtemp(join(tmpdir(), "deepagents-docker-runtime-"));
    try {
      await mkdir(join(staging, "plugins", "fixture_composition"), { recursive: true });
      for (const name of ["pyproject.toml", "langgraph.json", "agent.py"]) {
        await copyFile(join(fixtureBundle, name), join(staging, name));
      }
      await copyFile(
        join(fixtureBundle, "plugins", "fixture_composition", "__init__.py"),
        join(staging, "plugins", "fixture_composition", "__init__.py"),
      );
      await writeFile(join(staging, "agent.py"), "# changed\n");
      const changed = await deepagentsDockerRuntimeInstallation(staging, signal);
      expect(changed.id).not.toBe(first.id);
      const inventory = await runtimeInventory(first, "linux/x64", signal);
      expect(inventory.identity).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  });

  it("rejects a missing host uv with ENV_RUNTIME_INSTALL_FAILED", async () => {
    process.env.UV_BIN = join(tmpdir(), "definitely-missing-uv-binary");
    process.env.PATH = "/nonexistent-path-for-test";
    await expect(deepagentsDockerRuntimeInstallation(fixtureBundle, new AbortController().signal)).rejects.toMatchObject({
      name: "DeepagentsRuntimeError",
      code: "ENV_RUNTIME_INSTALL_FAILED",
    });
  });

  it("rejects a non-linux uv binary with ENV_RUNTIME_INSTALL_FAILED", async () => {
    const staging = await mkdtemp(join(tmpdir(), "deepagents-docker-uv-"));
    try {
      const fakeUv = join(staging, "uv");
      await writeFile(fakeUv, "#!/bin/sh\necho 'uv 9.9.9'\n");
      await chmod(fakeUv, 0o755);
      process.env.UV_BIN = fakeUv;
      await expect(deepagentsDockerRuntimeInstallation(fixtureBundle, new AbortController().signal)).rejects.toMatchObject({
        name: "DeepagentsRuntimeError",
        code: "ENV_RUNTIME_INSTALL_FAILED",
      });
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  });
});
