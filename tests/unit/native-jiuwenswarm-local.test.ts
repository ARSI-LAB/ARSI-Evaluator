import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CommandSpec, EnvironmentSession } from "../../src/core/contracts/environment.js";
import { inspectResources as verifyResources } from "../../src/domains/harness/solvers/capabilities.js";
import { JiuwenswarmSolver } from "../../src/domains/harness/solvers/jiuwenswarm.js";
import { fakeHandle, model, preparationContext, sessionDefaults } from "../fixtures/native-preparation.js";
import { expectedRun, FixtureSolver, fixtureBundle, HARNESS, timeoutCases } from "../fixtures/jiuwenswarm-preparation.js";

const LOCAL_HARNESS = { ...HARNESS, actualVersion: "0.2.11" };

class LocalFixtureSolver extends FixtureSolver {
  protected override version = LOCAL_HARNESS.actualVersion;
}

function fakeLocalSession(options: {
  verifyDigest?: string;
  runtimeRoot: string;
  stateRoot: string;
  python: string;
}): {
  session: EnvironmentSession;
  started: CommandSpec[];
  solveSpec: () => CommandSpec | undefined;
} {
  const started: CommandSpec[] = [];
  let solve: CommandSpec | undefined;
  const session: EnvironmentSession = {
    id: "local-1",
    workdir: "/workspace",
    executionOutputDir: "/logs/agent",
    validationOutputDir: "/logs/verifier",
    metadata: {},
    runtime: {
      root: options.runtimeRoot,
      stateRoot: options.stateRoot,
      persistent: true,
      identity: "local-runtime-identity",
    },
    start: async spec => {
      started.push(spec);
      if (spec.executable === process.execPath) {
        if (spec.args[0]?.endsWith("install.mjs"))
          return fakeHandle({ stdout: `${JSON.stringify({ digest: options.verifyDigest, harness: LOCAL_HARNESS })}\n` });
        throw new Error(`unexpected CLI command: ${spec.args.join(" ")}`);
      }
      if (spec.executable === options.python) {
        solve = spec;
        return fakeHandle({});
      }
      throw new Error(`unexpected command: ${spec.executable}`);
    },
    upload: async () => {
      throw new Error("upload must not be called: the bundle is read from the host path");
    },
    ...sessionDefaults(),
  };
  return { session, started, solveSpec: () => solve };
}

function localSolver(jiuwenswarmTimeoutSeconds?: number) {
  return new LocalFixtureSolver(fixtureBundle,
    { ...model },
    { value: "secret-key", reference: null },
    { installation: async () => ({ id: "fixture-runtime", files: [], commands: [], probes: [] }) },
    { environmentName: "local", ...(jiuwenswarmTimeoutSeconds === undefined ? {} : { jiuwenswarmTimeoutSeconds }) },
  );
}

async function agentPaths(prefix: string): Promise<{ root: string; execution: string; runtimeRoot: string; stateRoot: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  const agent = join(root, "agent");
  const runtimeRoot = join(root, "runtime");
  const stateRoot = join(runtimeRoot, "state");
  await mkdir(agent, { recursive: true });
  await mkdir(stateRoot, { recursive: true });
  return { root, execution: agent, runtimeRoot, stateRoot };
}

describe("native jiuwenswarm local preparation", () => {
  it("requires a resolved release and honors legacy provenance without a release archive", async () => {
    const { signal } = preparationContext();
    const solver = new JiuwenswarmSolver(undefined, model, { value: "fixture", reference: null });
    try {
      await expect(solver.provenance(signal)).rejects.toThrow("missing resolved JiuwenSwarm release");
      const previous = { harness: "jiuwenswarm", harnessVersion: "0.2.11", runtimeSelection: "default" };
      expect(await solver.provenance(signal, previous)).toMatchObject(previous);
      expect((await solver.runtimeInstallation(signal)).commands[1]?.args).toContain("workswarm==0.2.11");
    } finally { await solver.dispose(); }
  });

  it.each(timeoutCases)("caps the CLI timeout at $expected seconds", async ({ timeoutSeconds, remaining, expected }) => {
    const { signal, attemptContext } = preparationContext();
    const digest = (await verifyResources(fixtureBundle,"jiuwenswarm")).digest;
    const paths = await agentPaths("jiuwenswarm-local-");
    const python = join(paths.runtimeRoot, "jiuwenswarm/home", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
    try {
      const { session, started, solveSpec } = fakeLocalSession({
        verifyDigest: digest,
        runtimeRoot: paths.runtimeRoot,
        stateRoot: paths.stateRoot,
        python,
      });
      const solver = localSolver(timeoutSeconds);
      await solver.provenance(signal);
      const prepared = await solver.prepare(session, attemptContext(paths));
      await prepared.solve({ id: "test:0", prompt: "hello" }, { ...attemptContext(paths), remainingMs: () => remaining }).catch(() => {});
      await prepared.dispose?.(signal);

      const verify = started.find(spec => spec.args[0]?.endsWith("install.mjs"));
      expect(verify?.executable).toBe(process.execPath);
      expect(verify?.args[0]).toBe(join(paths.runtimeRoot, "jiuwenswarm", "assets", "install.mjs"));
      expect(verify?.args).toContain(digest);
      expect(verify?.cwd).toBe(paths.runtimeRoot);
      expect(verify?.env).toMatchObject({ AGENT_MODEL_PROVIDER: "OpenAI", AGENT_MODEL_NAME: "gpt-fake" });

      const state = String(verify?.args[2]);
      expect(state.startsWith(paths.stateRoot)).toBe(true);

      const solve = solveSpec();
      expect(solve?.outputBufferBytes).toBeNull();
      expect(solve?.executable).toBe(python);
      expect(solve?.args).toEqual([join(paths.runtimeRoot, "jiuwenswarm", "multimodal-runner.py")]);
      expect(solve?.cwd).toBe(state);
      expect(JSON.parse(String(solve?.input))).not.toHaveProperty("retryProjectLock");
      expect(JSON.parse(String(solve?.input)).run).toEqual(expectedRun(expected));
      expect(solve?.env).toMatchObject({
        PYTHONIOENCODING: "utf-8",
        JIUWENSWARM_DATA_DIR: state,
        API_BASE: model.endpoint,
        API_KEY: "secret-key",
        MODEL_NAME: "gpt-fake",
        MODEL_PROVIDER: "OpenAI",
        ENDPOINT_PROFILE: "openai",
        HOME: state,
        USERPROFILE: state,
      });
      expect(solve?.inheritEnv).toBe(false);

      const installation = JSON.parse(await readFile(join(paths.execution, "installation.json"), "utf8"));
      expect(installation).toMatchObject({
        digest,
        harness: LOCAL_HARNESS,
        home: state,
        runtimeIdentity: "local-runtime-identity",
      });
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });
});
