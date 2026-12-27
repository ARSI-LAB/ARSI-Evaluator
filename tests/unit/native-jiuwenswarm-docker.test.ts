import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import type { CommandSpec, EnvironmentSession, ProcessHandle } from "../../src/core/contracts/environment.js";
import type { AttemptContext } from "../../src/core/contracts/component.js";
import { inspectResources as verifyResources } from "../../src/domains/harness/solvers/capabilities.js";
import { JIUWENSWARM_PROCESS_CLI_MARKER } from "../../src/runtimes/jiuwenswarm/runtime.js";
import { JiuwenswarmSolver, parseJiuwenswarmConfig } from "../../src/domains/harness/solvers/jiuwenswarm.js";

const fixtureBundle = join(import.meta.dirname, "..", "fixtures", "harness-resources", "jiuwenswarm");
const signal = new AbortController().signal;

const model = {
  name: "gpt-fake",
  endpoint: "http://model-endpoint.example:8080/v1",
  provider: null,
  api: "openai-completions",
} as const;

const HARNESS = { name: "jiuwenswarm", versionRange: "*", actualVersion: "0.2.13" };

class FixtureSolver extends JiuwenswarmSolver {
  protected override version = HARNESS.actualVersion;
  selectFixtureVersion(version: string) { this.version = version; }
}

function fakeHandle(output: { stdout?: string }): ProcessHandle {
  const bytes = output.stdout === undefined ? [] : [new TextEncoder().encode(output.stdout)];
  async function* stdout() {
    for (const chunk of bytes) yield chunk;
  }
  async function* stderr() {}
  return {
    stdout: stdout(),
    stderr: stderr(),
    done: Promise.resolve({ code: 0, signal: null }),
    stop: async () => {},
  };
}

type SessionOptions = {
  verifyDigest?: string;
  probeOutput?: string;
  persistent?: boolean;
  version?: string;
  modelEndpoint?: { baseUrl: string; originEndpoint: string };
};

function fakeDockerSession(options: SessionOptions = {}): {
  session: EnvironmentSession;
  started: CommandSpec[];
  uploaded: string[];
  solveSpec: () => CommandSpec | undefined;
} {
  const started: CommandSpec[] = [];
  const uploaded: string[] = [];
  let solve: CommandSpec | undefined;
  const session: EnvironmentSession = {
    id: "container-12",
    workdir: "/workspace",
    executionOutputDir: "/logs/agent",
    validationOutputDir: "/logs/verifier",
    metadata: {},
    runtime: {
      root: "/opt/evaluator-agent",
      stateRoot: "/opt/evaluator-agent/state",
      persistent: options.persistent ?? false,
      identity: "docker-image-identity",
    },
    ...(options.modelEndpoint === undefined ? {} : { modelEndpoint: options.modelEndpoint }),
    start: async spec => {
      started.push(spec);
      if (spec.executable === "node" && spec.args[0] === "-e") return fakeHandle({});
      if (spec.args[0]?.endsWith("install.mjs")) {
        return fakeHandle({ stdout: `${JSON.stringify({ digest: options.verifyDigest, harness: { ...HARNESS, actualVersion: options.version ?? HARNESS.actualVersion } })}\n` });
      }
      if (spec.executable.endsWith("/bin/python")) {
        if (spec.args[0]?.endsWith("/multimodal-runner.py")) {
          solve = spec;
          return fakeHandle({});
        }
        return fakeHandle({ stdout: `${options.probeOutput ?? JIUWENSWARM_PROCESS_CLI_MARKER}\n` });
      }
      if (spec.executable === "cat") return fakeHandle({ stdout: `preferred_language: zh\nmodels:\n  defaults:\n    - model_client_config:\n        timeout: 1800\n        custom_headers: {}\n      model_config_obj:\n        max_tokens: 32768\n        reasoning_level: medium\n        context_window: 262144\n` });
      throw new Error(`unexpected command: ${spec.executable} ${spec.args.join(" ")}`);
    },
    upload: async (source, target) => {
      if (target.startsWith("/opt/evaluator-agent/state/candidate-")) {
        expect((await verifyResources(source, "jiuwenswarm")).digest).toBe((await verifyResources(fixtureBundle, "jiuwenswarm")).digest);
        return;
      }
      if (!target.endsWith("/config/config.yaml")) throw new Error("unexpected upload destination");
      uploaded.push(await readFile(source, "utf8"));
    },
    download: async () => {
      throw new Error("download must not be called");
    },
    exportState: async () => {
      throw new Error("exportState must not be called");
    },
    restoreState: async () => {
      throw new Error("restoreState must not be called");
    },
    dispose: async () => {},
  };
  return { session, started, solveSpec: () => solve, uploaded };
}

function attemptContext(paths: { root: string; execution: string }): AttemptContext {
  return {
    key: { runId: "run-1", unitId: "test:0", attemptId: "attempt-1" },
    paths: { ...paths, validation: join(paths.root, "verifier"), products: join(paths.root, "artifacts") },
    signal,
  };
}

function dockerSolver(jiuwenswarmTimeoutSeconds?: number, reasoningEffort?: "low") {
  return new FixtureSolver(fixtureBundle,
    { ...model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) },
    { value: "secret-key", reference: null },
    { installation: async () => ({ id: "fixture-runtime", files: [], commands: [], probes: [] }) },
    { environmentName: "docker", ...(jiuwenswarmTimeoutSeconds === undefined ? {} : { jiuwenswarmTimeoutSeconds }) },
  );
}

async function agentPaths(prefix: string): Promise<{ root: string; execution: string }> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const agent = join(root, "agent");
  await mkdir(agent, { recursive: true });
  return { root, execution: agent };
}

it("an explicit service effort selects the native JiuwenSwarm model preset", async () => {
  const digest = (await verifyResources(fixtureBundle,"jiuwenswarm")).digest;
  const { session, solveSpec, uploaded } = fakeDockerSession({ verifyDigest: digest });
  const solver = dockerSolver(undefined, "low");
  await solver.provenance(signal);
  const paths = await agentPaths("jiuwenswarm-effort-");
  try {
    const prepared = await solver.prepare(session, attemptContext(paths));
    await prepared.solve({ id: "test:0", prompt: "hello" }, attemptContext(paths)).catch(() => {});
    expect(solveSpec()?.args[0]).toMatch(/multimodal-runner\.py$/);
    expect(JSON.parse(String(solveSpec()?.input)).run.model).toBe(model.name);
    expect(solveSpec()?.env).toMatchObject({ MODEL_NAME: model.name });
    expect(solveSpec()?.env).not.toHaveProperty("EVALUATOR_REASONING_EFFORT");
    const installed = parseYaml(uploaded[0]!);
    expect(installed.models.defaults[0].model_config_obj.reasoning_level).toBe("low");
    await prepared.dispose?.(signal);
  } finally {
    await rm(paths.root, { recursive: true, force: true });
  }
});

describe("native jiuwenswarm docker preparation", () => {
  it.each(["0.2.11", "0.2.13"])("only enables project lock recovery for the verified Docker version %s", async version => {
    const digest = (await verifyResources(fixtureBundle, "jiuwenswarm")).digest;
    const { session, solveSpec } = fakeDockerSession({ verifyDigest: digest, version });
    const solver = dockerSolver();
    solver.selectFixtureVersion(version);
    await solver.provenance(signal);
    const paths = await agentPaths("jiuwenswarm-project-lock-");
    try {
      const prepared = await solver.prepare(session, attemptContext(paths));
      await prepared.solve({ id: "test:0", prompt: "hello" }, attemptContext(paths)).catch(() => {});
      const input = JSON.parse(String(solveSpec()?.input));
      expect(input.retryProjectLock).toBe(version === "0.2.11" ? true : undefined);
      expect(input.run).not.toHaveProperty("retryProjectLock");
      await prepared.dispose?.(signal);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it.each([
    { timeoutSeconds: undefined, remaining: 28_800_000, expected: 28_800 },
    { timeoutSeconds: 1200, remaining: 28_800_000, expected: 1200 },
    { timeoutSeconds: 1200, remaining: 31_500, expected: 32 },
  ])("caps the CLI timeout at $expected seconds", async ({ timeoutSeconds, remaining, expected }) => {
    const digest = (await verifyResources(fixtureBundle,"jiuwenswarm")).digest;
    const { session, started, solveSpec, uploaded } = fakeDockerSession({
      verifyDigest: digest,
      modelEndpoint: { baseUrl: "http://127.0.0.1:9090/v1", originEndpoint: model.endpoint },
    });
    const solver = dockerSolver(timeoutSeconds);
    await solver.provenance(signal);
    const paths = await agentPaths("jiuwenswarm-docker-");
    try {
      const prepared = await solver.prepare(session, attemptContext(paths));
      expect(uploaded).toHaveLength(1);
      const installed = parseYaml(uploaded[0]!) as { preferred_language: string; models: { defaults: {
        model_client_config: Record<string, unknown>; model_config_obj: Record<string, unknown>;
      }[] } };
      expect(installed.preferred_language).toBe("zh");
      expect(installed.models.defaults[0]!.model_config_obj).toEqual({ max_tokens: 32768,
        reasoning_level: "medium", context_window: 262144 });
      expect(installed.models.defaults[0]!.model_client_config).toMatchObject({ timeout: 300,
        stream_first_chunk_timeout: 180, stream_idle_timeout: 120, custom_headers: {} });
      expect(uploaded[0]).not.toContain("secret-key");
      // An empty protocol stream makes consumeJiuwenswarm fail, which is fine here.
      await prepared.solve({ id: "test:0", prompt: "hello" }, { ...attemptContext(paths), remainingMs: () => remaining }).catch(() => {});
      await prepared.dispose?.(signal);

      const verify = started.find(spec => spec.args[0]?.endsWith("install.mjs"));
      expect(verify?.executable).toBe("node");
      expect(verify?.args[0]).toBe("/opt/evaluator-agent/jiuwenswarm/assets/install.mjs");
      expect(verify?.args[1]).toMatch(/^\/opt\/evaluator-agent\/state\/candidate-[a-f0-9-]{36}$/u);
      expect(verify?.args).toContain(digest);
      expect(verify?.cwd).toBe("/opt/evaluator-agent");
      expect(verify?.env).toMatchObject({ AGENT_MODEL_PROVIDER: "OpenAI", AGENT_MODEL_NAME: "gpt-fake" });

      const state = String(verify?.args[2]);
      expect(state.startsWith("/opt/evaluator-agent/state/native/attempt-")).toBe(true);

      const probe = started.find(spec => spec.executable.endsWith("/bin/python"));
      expect(probe?.executable).toBe("/opt/evaluator-agent/jiuwenswarm/home/bin/python");

      const solve = solveSpec();
      expect(solve?.executable).toBe("/opt/evaluator-agent/jiuwenswarm/home/bin/python");
      expect(solve?.args).toEqual(["/opt/evaluator-agent/jiuwenswarm/multimodal-runner.py"]);
      expect(solve?.cwd).toBe(state);
      expect(JSON.parse(String(solve?.input)).run).toEqual({
        schema_version: "0.1", type: "run", input: "hello", workspace: { cwd: "/workspace" },
        timeout_seconds: expected,
      });
      expect(solve?.env).toMatchObject({
        JIUWENSWARM_DATA_DIR: state,
        EVALUATOR_JIUWENSWARM_LOG_DIR: expect.stringMatching(/^\/opt\/evaluator-agent\/state\/scratch\//),
        API_BASE: "http://127.0.0.1:9090/v1",
        API_KEY: "secret-key",
        MODEL_NAME: "gpt-fake",
        MODEL_PROVIDER: "OpenAI",
        ENDPOINT_PROFILE: "openai",
        HOME: state,
        USERPROFILE: state,
        XDG_CONFIG_HOME: state + "/config",
        XDG_DATA_HOME: state + "/data",
        XDG_CACHE_HOME: expect.stringMatching(/^\/opt\/evaluator-agent\/state\/scratch\//),
        TMPDIR: expect.stringMatching(/^\/opt\/evaluator-agent\/state\/scratch\//),
        PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      });

      const installation = JSON.parse(await readFile(join(paths.execution, "installation.json"), "utf8"));
      expect(installation).toMatchObject({
        digest,
        harness: HARNESS,
        harnessVersion: HARNESS.actualVersion,
        runtimeIdentity: "docker-image-identity",
      });
      expect(installation.preparationIdentity).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it("keeps the configured endpoint when the environment does not map the model API", async () => {
    const digest = (await verifyResources(fixtureBundle,"jiuwenswarm")).digest;
    const { session, solveSpec } = fakeDockerSession({ verifyDigest: digest });
    const solver = dockerSolver();
    await solver.provenance(signal);
    const paths = await agentPaths("jiuwenswarm-docker-unmapped-");
    try {
      const prepared = await solver.prepare(session, attemptContext(paths));
      await prepared.solve({ id: "test:0", prompt: "hello" }, attemptContext(paths)).catch(() => {});
      await prepared.dispose?.(signal);
      expect(solveSpec()?.env.API_BASE).toBe(model.endpoint);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it("fails when the image carries no headless process CLI", async () => {
    const digest = (await verifyResources(fixtureBundle,"jiuwenswarm")).digest;
    const { session } = fakeDockerSession({ verifyDigest: digest, probeOutput: "ModuleNotFoundError" });
    const solver = dockerSolver();
    await solver.provenance(signal);
    const paths = await agentPaths("jiuwenswarm-docker-probe-");
    try {
      await expect(solver.prepare(session, attemptContext(paths))).rejects.toMatchObject({
        code: "SOURCE_CHANGED",
      });
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it.each(["\n", "\r\n"])("accepts SDK initialization logs before the final CLI marker (%j)", async newline => {
    const digest = (await verifyResources(fixtureBundle,"jiuwenswarm")).digest;
    const { session } = fakeDockerSession({
      verifyDigest: digest,
      probeOutput: `INFO Registered connector pool${newline}${JIUWENSWARM_PROCESS_CLI_MARKER}${newline}`,
    });
    const solver = dockerSolver();
    await solver.provenance(signal);
    const paths = await agentPaths("jiuwenswarm-docker-probe-logs-");
    try {
      const prepared = await solver.prepare(session, attemptContext(paths));
      expect(JSON.parse(await readFile(join(paths.execution, "installation.json"), "utf8"))).toMatchObject({ digest });
      await prepared.dispose?.(signal);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it("rejects a probe error after an earlier success marker", async () => {
    const digest = (await verifyResources(fixtureBundle,"jiuwenswarm")).digest;
    const { session } = fakeDockerSession({
      verifyDigest: digest,
      probeOutput: `${JIUWENSWARM_PROCESS_CLI_MARKER}\nModuleNotFoundError`,
    });
    const solver = dockerSolver();
    await solver.provenance(signal);
    const paths = await agentPaths("jiuwenswarm-docker-probe-trailing-");
    try {
      await expect(solver.prepare(session, attemptContext(paths))).rejects.toMatchObject({ code: "SOURCE_CHANGED" });
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it("rejects a verify digest that differs from the locked candidate", async () => {
    const { session } = fakeDockerSession({ verifyDigest: "sha256:" + "0".repeat(64) });
    const solver = dockerSolver();
    await solver.provenance(signal);
    const paths = await agentPaths("jiuwenswarm-docker-digest-");
    try {
      await expect(solver.prepare(session, attemptContext(paths))).rejects.toMatchObject({
        code: "SOURCE_CHANGED",
      });
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it("rejects a persistent runtime and the DSH-only home options", async () => {
    const digest = (await verifyResources(fixtureBundle,"jiuwenswarm")).digest;
    const paths = await agentPaths("jiuwenswarm-docker-local-");
    try {
      const local = fakeDockerSession({ verifyDigest: digest, persistent: true });
      await expect(dockerSolver().prepare(local.session, attemptContext(paths))).rejects.toMatchObject({
        code: "ENV_RUNTIME_INSTALL_FAILED",
      });
      expect(()=>parseJiuwenswarmConfig({dshhome:"/tmp/dsh-home"})).toThrow(/unknown field dshhome/);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it("declares node only for the docker jiuwenswarm combination", async () => {
    const docker = dockerSolver();
    const defaults = { runtimeSelection: "default", runtimeReproducibility: "limited" };
    expect(await docker.provenance(signal)).toMatchObject(defaults);
    expect(docker.requirements()).toEqual([
      { name: "node", version: "24.x", platform: "any" },
      { name: "shell", version: "any", platform: "any" },
    ]);
    const local = new FixtureSolver(fixtureBundle,
      { ...model },
      { value: "secret-key", reference: null },
      { installation: async () => ({ id: "fixture-runtime", files: [], commands: [], probes: [] }) },
    );
    expect(await local.provenance(signal)).toMatchObject(defaults);
    expect(local.requirements()).toEqual([{ name: "shell", version: "any", platform: "any" }]);
  });
});
