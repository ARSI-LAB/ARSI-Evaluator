import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
