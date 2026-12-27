import { execFile } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { prepareSolverLayer } from "../../src/infrastructure/containers/solver-runtime.js";

const exec = promisify(execFile);

test("installation does not probe against builder libraries and failed final probes are fatal", async () => {
  const root = await mkdtemp(join(tmpdir(), "runtime-final-probe-"));
  try {
    const source = join(root, "package.json");
    await writeFile(source, "{}");
    const signal = AbortSignal.timeout(10000);
    const layer = await prepareSolverLayer({
      id: "final-probe",
      files: [{ source, target: "package.json" }],
      commands: [{ executable: "node", args: ["-e", "console.log('installed')"] }],
      probes: [{ executable: "node", args: ["-e", "if (!process.env.TASK_LIBRARY) process.exit(17)"] }],
    }, "linux/amd64", signal);
    await layer.write(root, signal);
    const stage = (manifest: string, library: string) => exec(process.execPath,
      [join(root, "install-runtime.mjs"), root, join(root, manifest)], { env: { ...process.env, TASK_LIBRARY: library } });
    expect((await stage("installation.json", "")).stdout.trim()).toBe("installed");
    await expect(stage("probes.json", "")).rejects.toThrow("runtime command failed: node (17)");
    expect((await stage("probes.json", "available")).stdout).toBe("");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runtime probes inherit the trusted installer Node even without node on PATH", async () => {
  const root = await mkdtemp(join(tmpdir(), "runtime-node-path-"));
  try {
    const source = join(root, "package.json");
    await writeFile(source, "{}");
    const signal = new AbortController().signal;
    const layer = await prepareSolverLayer({ id: "node-path-regression", files: [{ source, target: "package.json" }],
      commands: [], probes: [{ executable: "node", args: ["-e", "console.log(process.execPath)"] }] }, "linux/amd64", signal);
    await layer.write(root, signal);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH"));
    const result = await exec(process.execPath, [join(root, "install-runtime.mjs"), root, join(root, "probes.json")], {
      env: { ...env, PATH: "" },
    });
    expect(result.stdout.trim()).toBe(process.execPath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["installation", "probes"])("%s has a disposable home and cannot seed attempt state", async stage => {
  const root = await mkdtemp(join(tmpdir(), "runtime-cleanliness-"));
  try {
    const signal = AbortSignal.timeout(10000);
    const source = join(root, "package.json");
    await writeFile(source, "{}");
    const layer = await prepareSolverLayer({ id: "probe-clean", files: [{ source, target: "package.json" }],
      commands: [], probes: [] }, "linux/amd64", signal);
    await layer.write(root, signal);
    const manifest = join(root, stage + ".json");
    const invoke = async (script: string) => {
      await writeFile(manifest, JSON.stringify([{ executable: "node", args: ["-e", script] }]));
      return exec(process.execPath, [join(root, "install-runtime.mjs"), root, manifest]);
    };
    const { stdout } = await invoke([
      "const fs = require('node:fs'), path = require('node:path');",
      "for (const key of ['HOME','XDG_DATA_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','TMPDIR'])",
      "fs.writeFileSync(path.join(process.env[key], 'session.db'), 'temporary');",
      "console.log(process.env.HOME)",
    ].join("\n"));
    expect(stdout.trim()).not.toBe(process.env.HOME);
    await expect(stat(stdout.trim())).rejects.toMatchObject({ code: "ENOENT" });
    await expect(invoke("const fs = require('node:fs'); fs.mkdirSync('state'); fs.writeFileSync('state/session.db','')"))
      .rejects.toThrow(/pre-existing attempt state/u);
    await expect(invoke("process.exit(42)")).rejects.toThrow(/pre-existing attempt state/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("Docker probes can read relative assets without retaining cwd logs", async () => {
  const root = await mkdtemp(join(tmpdir(), "runtime-probe-workdir-"));
  try {
    const source = join(root, "entry.txt");
    await writeFile(source, "loaded");
    const signal = AbortSignal.timeout(10_000);
    const layer = await prepareSolverLayer({ id: "probe-workdir", files: [{ source, target: "entry.txt" }],
      commands: [], probes: [{ executable: "node", args: ["-e", [
        "const fs = require('node:fs'); console.log(fs.readFileSync('entry.txt','utf8'));",
        "fs.writeFileSync('native.log', 'probe');",
      ].join("\n")] }] }, "linux/amd64", signal);
    await layer.write(root, signal);
    const { stdout } = await exec(process.execPath,
      [join(root, "install-runtime.mjs"), root, join(root, "probes.json"), "--probe"]);
    expect(stdout.trim()).toBe("loaded");
    await expect(stat(join(root, "native.log"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
