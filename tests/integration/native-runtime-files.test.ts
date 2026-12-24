import { execFile } from "node:child_process";
import { readFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { piInstallerFiles } from "../../src/runtimes/pi/runtime.js";
import { inspect as inspectDsh } from "../../src/runtimes/dsh/assets/resources.mjs";
import { inspect as inspectPi } from "../../src/runtimes/pi/assets/resources.mjs";
import { dshRuntimeInstallation } from "../../src/runtimes/dsh/runtime.js";
import { DshSolver } from "../../src/domains/harness/solvers/dsh.js";
import { copyRuntimeInventory, runtimeInventory } from "../../src/infrastructure/runtime-installation/install.js";

const execFileAsync = promisify(execFile);

// These tests hash/copy a full SDK and spawn Node processes. Keep an explicit
// I/O budget so parallel Windows filesystem activity does not use the 5s unit-test default.
describe("native resource installer runtime files", () => {
  it("resumes Docker DSH only against the recorded resource digest", async () => {
    const solver = new DshSolver(resolve("tests/fixtures/harness-resources/dsh"),
      { name: "fixture-model", endpoint: "http://localhost", provider: null, api: "openai-completions" },
      { value: "fixture-key", reference: null }, undefined, { environmentName: "docker" },
    );
    const signal = AbortSignal.timeout(20_000);
    try {
      const saved = await solver.provenance(signal);
      expect(saved.harnessVersion).toBe("0.2.2-rc.1");
      const invalid = { ...saved, harnessVersion: "invalid" };
      await expect(solver.provenance(signal, invalid)).rejects.toThrow("valid semver");
      await expect(solver.provenance(signal, { ...invalid, solverResourceContent: "other" }))
        .resolves.toEqual(saved);
    } finally {
      await solver.dispose();
    }
  });

  it("does not require user files for plain DSH or Hermes", async () => {
    const { inspect: inspectHermes } = await import("../../src/runtimes/hermes/assets/resources.mjs");
    const dsh = await inspectDsh(undefined);
    const hermes = await inspectHermes(undefined);
    expect(dsh.harness.name).toBe("dsh");
    expect(hermes.harness.name).toBe("hermes");
    expect(dsh.digest).not.toBe(hermes.digest);
    expect(dsh.hasSkills).toBeUndefined();
  });

  it("installs Pi resources in its private home without another Solver or a host checkout", async () => {
    const signal = new AbortController().signal;
    const files = await piInstallerFiles();
    const inventory = await runtimeInventory({ id: "native-pi-install-test", files, commands: [], probes: [] }, process.platform, signal);
    const root = await mkdtemp(join(tmpdir(), "native-pi-install-"));
    try {
      await copyRuntimeInventory(inventory, root, signal);
      const resources = join(root, "pi-resources");
      await mkdir(join(resources, "agent"), { recursive: true });
      await mkdir(join(resources, "skills", "demo"), { recursive: true });
      await mkdir(join(resources, "extensions", "demo"), { recursive: true });
      await writeFile(join(resources, "agent", "instructions.md"), "# probe\n");
      await writeFile(join(resources, "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: Fixture skill for runtime installation.\n---\n# skill\n");
      await writeFile(join(resources, "settings.json"), "\uFEFF{}\n");
      await writeFile(join(resources, "dependencies.lock"), '\uFEFF{"python":{"packages":[]}}');
      await writeFile(join(resources, "skills", ".ignore"), "ignored.md\n");
      await writeFile(join(resources, "extensions", "demo", "package.json"), JSON.stringify({
        name: "probe-extension",
        pi: { extensions: ["./extension.js"] },
      }));
      await writeFile(join(resources, "extensions", "demo", "extension.js"), "export default function extension() {}\n");
      const state = join(root, "state");
      const home = join(state, "home");
      await mkdir(state, { recursive: true });
      const { digest } = await inspectPi(resources);
      const entry = join(root, "pi", "assets", "install.mjs");
      const installed = await execFileAsync(process.execPath, [entry, resources, home, digest], { cwd: root });
      expect(JSON.parse(installed.stdout)).toMatchObject({ digest, extensions: 1 });
      const codingAgentDir = join(resolve(home), "agent");
      expect(await readFile(join(codingAgentDir,"AGENTS.md"),"utf8")).toBe("# probe\n");
      const settings = JSON.parse(await readFile(join(codingAgentDir, "settings.json"), "utf8"));
      expect(settings.extensions).toEqual([join(codingAgentDir, "extensions", "demo", "extension.js")]);
      await writeFile(join(resources, "settings.json"), '{"unexpected":true}');
      await expect(execFileAsync(process.execPath, [entry, resources, home, digest])).rejects.toThrow(/digest changed/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("ships only DSH setup code and enforces peer constraints on isolated workers", async () => {
    const signal = AbortSignal.timeout(20_000);
    const installation = await dshRuntimeInstallation(signal);
    expect(installation.files.map(file => file.target)).toContain("dsh/assets/install.mjs");
    expect(installation.files.map(file => file.target)).toContain("dsh-output-hook.mjs");
    expect(installation.files.filter(file => file.target.endsWith("/install.mjs")).map(file => file.target))
      .toEqual(["dsh/assets/install.mjs"]);
    const inventory = await runtimeInventory(installation, process.platform, signal);
    const root = await mkdtemp(join(tmpdir(), "native-dsh-runtime-test-"));
    try {
      await copyRuntimeInventory(inventory, root, signal);
      const resources = join(root, "inputs");
      const plugin = join(resources, "plugins", "probe");
      await mkdir(plugin, { recursive: true });
      const manifest = join(plugin, "package.json");
      await writeFile(manifest, JSON.stringify({ name: "test-plugin", peerDependencies: { "@deepseek-ai/dsh": "^1" } }));
      const identity = await inspectDsh(resources);
      expect(identity.harness.versionRange).toBe("^1");
      const bin = join(root, "local-dsh.mjs");
      await writeFile(bin, "import fs from 'node:fs'; fs.appendFileSync('actions', JSON.stringify(process.argv.slice(2)) + '\\n');");
      const run = () => execFileAsync(process.execPath, [
        join(root, "dsh/assets/install.mjs"), resources, join(root, "state"), identity.digest, "test",
      ], { cwd: root, env: { ...process.env, DSH_BIN: bin } });
      await run();
      const calls = (await readFile(join(root, "actions"), "utf8")).trim().split("\n").map(row => JSON.parse(row));
      expect(calls.at(-1).slice(0, 4)).toEqual(["plugin", "--profile", "test", "add"]);
      expect(JSON.parse(await readFile(join(calls.at(-1)[4], "package.json"), "utf8")).name).toBe("test-plugin");
      await writeFile(manifest, JSON.stringify({ name: "other" }));
      await expect(run()).rejects.toThrow(/digest changed/);
      expect((await readFile(join(root, "actions"), "utf8")).trim().split("\n")).toHaveLength(calls.length);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
