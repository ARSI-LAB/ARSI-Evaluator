import { executionAccess } from "../../src/core/validation/environment-access.js";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { LocalEnvironment } from "../../src/plugins/environments/local/environment.js";
import { AgentBundleSolver } from "../../src/domains/harness/solvers/agentbundle.js";
import { assertAtif } from "../../src/core/artifacts/read-atif.js";
import type { EnvironmentSession } from "../../src/core/contracts/environment.js";

const bundlePath = process.env.HERMES_BUNDLE_PATH ?? resolve("tests/fixtures/agentbundle/hermes");

test("live local hermes bundle installs once and answers through the mock model", async () => {
  const root = resolve(".scratch/agentbundle-hermes-live");
  const cache = join(root, "cache");
  const workspaces = join(root, "workspaces");
  await Promise.all([mkdir(cache, { recursive: true }), mkdir(workspaces, { recursive: true })]);
  const run = await mkdtemp(join(root, "run-"));
  const model = spawn(process.execPath, [resolve("tests/fixtures/hermes-model-server.mjs")], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let stderr = "";
  model.stderr.on("data", bytes => { stderr += String(bytes); });
  let stdout = "";
  const port = await new Promise<number>((resolvePort, reject) => {
    const output = (bytes: Buffer) => {
      stdout += bytes.toString("utf8");
      const line = stdout.split(String.fromCharCode(10))[0];
      if (!line) return;
      model.stdout.off("data", output);
      try { resolvePort((JSON.parse(line) as { port: number }).port); }
      catch (error) { reject(error); }
    };
    model.stdout.on("data", output);
    model.once("error", reject);
    model.once("exit", code => reject(new Error(`mock model exited ${code}: ${stderr}`)));
  });

  const solver = new AgentBundleSolver(bundlePath, {
    name: "office-mock-model",
    endpoint: `http://127.0.0.1:${port}/v1`,
    provider: null,
    api: "openai-completions",
  }, { value: "hermes-smoke-secret", reference: null });
  const signal = AbortSignal.timeout(1_800_000);
  const sessions = new Set<EnvironmentSession>();
  try {
    const provenance = await solver.provenance(signal);
    expect(provenance.harness).toBe("hermes");
    const installation = await solver.runtimeInstallation(signal);
    expect(installation.id.startsWith("hermes:")).toBe(true);
    const environment = new LocalEnvironment(workspaces, cache);
    const attempt = join(run, "attempt-1");
    const paths = { root: attempt, execution: join(attempt, "agent"), validation: join(attempt, "verifier"), products: join(attempt, "artifacts") };
    await mkdir(paths.execution, { recursive: true });
    const context = { key: { runId: "agentbundle-hermes-live", unitId: "task-1", attemptId: "attempt-1" }, paths, signal };
    const session = await environment.prepare({ workdir: ".", image: null, initialFiles: [], runtime: solver.requirements(), installation }, paths, executionAccess, signal);
    sessions.add(session);
    const prepared = await solver.prepare(session, context);
    try {
      const result = await prepared.solve({ id: "task-1", prompt: "what is 6*7? answer with just the number" }, context);
      expect(result.finalText).toContain("Answer: 42");
      expect(result.usage).toBeDefined();
      const trajectory: unknown = JSON.parse(await readFile(join(paths.execution, "trajectory.json"), "utf8"));
      assertAtif(trajectory, context.key);
      expect(trajectory.extra.complete).toBe(true);
      expect(trajectory.steps.at(-1)).toMatchObject({ source: "agent", message: result.finalText });
      // The install wrote an installation.json and merged a hermes config.yaml.
      const installationJson = JSON.parse(await readFile(join(paths.execution, "installation.json"), "utf8")) as { profile: string; reused: boolean };
      // The install record profile is the bundle manifest name (no explicit --profile is passed).
      const bundleManifest = await readFile(join(bundlePath, "bundle.yaml"), "utf8");
      expect(installationJson.profile).toBe(/^name:\s*(\S+)/m.exec(bundleManifest)?.[1]);
      expect(installationJson.reused).toBe(false);
    } finally {
      await prepared.dispose?.(AbortSignal.timeout(5000));
      await session.dispose(AbortSignal.timeout(5000));
      sessions.delete(session);
    }
  } finally {
    await Promise.all([...sessions].map(session => session.dispose(AbortSignal.timeout(5000)).catch(() => {})));
    if (model.exitCode === null && model.signalCode === null) {
      const exited = new Promise<void>(resolveExit => model.once("exit", () => resolveExit()));
      model.kill();
      await exited;
    }
    await rm(run, { recursive: true, force: true });
  }
}, 1_800_000);
