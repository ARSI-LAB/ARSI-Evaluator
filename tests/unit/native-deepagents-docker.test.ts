import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CommandSpec, EnvironmentSession, ProcessHandle } from "../../src/core/contracts/environment.js";
import type { AttemptContext } from "../../src/core/contracts/component.js";
import { inspectResources as verifyResources } from "../../src/domains/harness/solvers/capabilities.js";
import { DeepagentsSolver } from "../../src/domains/harness/solvers/deepagents.js";

const fixtureBundle = join(import.meta.dirname, "..", "fixtures", "harness-resources", "deepagents");
const signal = new AbortController().signal;

const model = {
  name: "gpt-fake",
  endpoint: "http://model-endpoint.example:8080/v1",
  provider: null,
  api: "openai-completions",
} as const;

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
  runtimeIdentity?: string;
  verifyDigest?: string;
  probeVersion?: string;
  modelEndpoint?: { baseUrl: string; originEndpoint: string };
};

function fakeSession(options: SessionOptions = {}): {
  session: EnvironmentSession;
  started: CommandSpec[];
  solveSpec: () => CommandSpec | undefined;
} {
  const started: CommandSpec[] = [];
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
      persistent: false,
      identity: options.runtimeIdentity ?? "docker-image-identity",
    },
    ...(options.modelEndpoint === undefined ? {} : { modelEndpoint: options.modelEndpoint }),
    start: async spec => {
      started.push(spec);
      if (spec.executable === "node" && spec.args[0] === "-e") return fakeHandle({});
      if (spec.args[0]?.endsWith("install.mjs")) {
        return fakeHandle({
          stdout: `${JSON.stringify({
            digest: options.verifyDigest,
            harness: { name: "deepagents", versionRange: "*", actualVersion: "0.7.15" },
          })}\n`,
        });
      }
      if (spec.executable.endsWith("/bin/python") && spec.args[0]?.startsWith("-c")) {
        const code = spec.args.join(" ");
        return fakeHandle({
          stdout: `${code.includes("certifi")
            ? "/opt/evaluator-agent/deepagents/home/lib/python3.12/site-packages/certifi/cacert.pem"
            : options.probeVersion ?? "0.7.15"}\n`,
        });
      }
      if (spec.executable.endsWith("/bin/python")) {
        solve = spec;
        return fakeHandle({});
      }
      throw new Error(`unexpected command: ${spec.executable} ${spec.args.join(" ")}`);
    },
    upload: async (source, target) => {
      expect(target).toMatch(/^\/opt\/evaluator-agent\/state\/candidate-[a-f0-9-]{36}$/u);
      expect((await verifyResources(source, "deepagents")).digest).toBe((await verifyResources(fixtureBundle, "deepagents")).digest);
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
  return { session, started, solveSpec: () => solve };
}

function attemptContext(paths: { root: string; execution: string }): AttemptContext {
  return {
    key: { runId: "run-1", unitId: "test:0", attemptId: "attempt-1" },
    paths: { ...paths, validation: join(paths.root, "verifier"), products: join(paths.root, "artifacts") },
    signal,
  };
}

describe.skipIf(process.platform === "win32")("native deepagents local preparation", () => {
  it.each(["python", "uv"])("passes only the probed %s installer to resource installation", async source => {
    const root = await mkdtemp(join(tmpdir(), "deepagents-local-installer-"));
    try {
      const python = join(root, "python3.12");
      await writeFile(python, "#!/bin/sh\necho 3.12.13\n", { mode: 0o755 });
      if (source === "uv") await writeFile(join(root, "uv"), "#!/bin/sh\necho 'uv 0.9.5'\n", { mode: 0o755 });
      vi.stubEnv("PATH", root);
      vi.stubEnv("UV_BIN", undefined);
      vi.stubEnv("PYTHON_BIN", source === "uv" ? python : undefined);
      const { digest } = await verifyResources(fixtureBundle, "deepagents");
      const { session, started } = fakeSession({ verifyDigest: digest });
      session.runtime = { root, stateRoot: root, persistent: true, identity: "local-test" };
      const solver = new DeepagentsSolver(
        fixtureBundle,
        { ...model },
        { value: "unused", reference: null },
        { installation: async () => ({ id: "fixture-runtime", files: [], commands: [], probes: [] }) },
        { environmentName: "local" },
      );
      const provenance = await solver.provenance(signal);
      expect(provenance.pythonRuntime).toBe(source === "uv" ? "uv 0.9.5" : "python 3.12.13");
      const prepared = await solver.prepare(session, attemptContext({ root, execution: join(root, "agent") }));
      await prepared.dispose?.(signal);
      const install = started.find(command => command.args[0]?.endsWith("install.mjs"));
      expect(install?.env?.HOME).toContain("attempt-");
      expect(install?.env?.HOME).not.toBe(install?.args[2]);
      expect(install?.env?.PYTHON_BIN).toBe(source === "python" ? "python3.12" : undefined);
      expect(install?.env?.UV_BIN).toBe(source === "uv" ? "uv" : undefined);
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("native deepagents docker preparation", () => {
  it("rejects a prebuilt graph even for a run with default permissions", async () => {
    const bundle = await mkdtemp(join(tmpdir(), "deepagents-old-entry-"));
    try {
      await cp(fixtureBundle, bundle, { recursive: true });
      await writeFile(join(bundle, "langgraph.json"), JSON.stringify({ graphs: { agent: "./agent.py:agent" } }));
      await expect(verifyResources(bundle,"deepagents")).rejects.toThrow("build_agent_for_run");
    } finally {
      await rm(bundle, { recursive: true, force: true });
    }
  });

  it("verifies the uploaded graph, records installation evidence and returns the container solve handle", async () => {
    const digest = (await verifyResources(fixtureBundle,"deepagents")).digest;
    const { session, started, solveSpec } = fakeSession({
      verifyDigest: digest,
      modelEndpoint: { baseUrl: "http://127.0.0.1:9090/v1", originEndpoint: model.endpoint },
    });
    const paths = { root: await mkdtemp(join(tmpdir(), "deepagents-docker-prepare-")), execution: "" };
    paths.execution = join(paths.root, "agent");
    await mkdir(paths.execution, { recursive: true });
    try {
      const solver = new DeepagentsSolver(fixtureBundle,
        { ...model },
        { value: "secret-key", reference: null },
        { installation: async () => ({ id: "fixture-runtime", files: [], commands: [], probes: [] }) },
        { environmentName: "docker" },
      );
      const provenance = await solver.provenance(signal);
      expect(provenance).toMatchObject({
        harness: "deepagents",
        harnessVersion: "0.7.15",
        pythonRuntime: "docker uv-managed cpython 3.12 (provisioned in the solver image)",
      });
      const prepared = await solver.prepare(session, attemptContext(paths));
      expect(prepared.dispose).toBeDefined();
      // The solve command only launches through the prepared handle; an empty
      // protocol stream makes consumeDsh fail, which is fine for this unit.
      await prepared.solve({ id: "test:0", prompt: "hello" }, attemptContext(paths)).catch(() => {});
      await prepared.dispose?.(signal);

      const verify = started.find(spec => spec.args[0]?.endsWith("install.mjs"));
      expect(verify?.executable).toBe("node");
      expect(verify?.args[0]).toBe("/opt/evaluator-agent/deepagents/assets/install.mjs");
      expect(verify?.args[1]).toMatch(/^\/opt\/evaluator-agent\/state\/candidate-[a-f0-9-]{36}$/u);
      expect(verify?.args).toContain(digest);
      expect(verify?.cwd).toBe("/opt/evaluator-agent");

      const probe = started.find(spec => spec.executable.endsWith("/bin/python") && spec.args[0]?.startsWith("-c"));
      expect(probe?.executable).toBe("/opt/evaluator-agent/deepagents/home/bin/python");

      const solve = solveSpec();
      expect(solve?.executable).toBe("/opt/evaluator-agent/deepagents/home/bin/python");
      expect(solve?.args).toEqual([
        "/opt/evaluator-agent/deepagents/runner.py",
        "--graph-dir",
        verify?.args[1],
        "--factory-module",
        "agent.py",
        "--json",
      ]);
      expect(solve?.cwd).toBe("/workspace");
      expect(solve?.env).toMatchObject({
        AGENT_MODEL_PROVIDER: "openai",
        AGENT_MODEL_NAME: "gpt-fake",
        OPENAI_BASE_URL: "http://127.0.0.1:9090/v1",
        EVALUATOR_DEEPAGENTS_DOCKER: "1",
        EVALUATOR_RELAY_NODE: "node",
        EVALUATOR_RELAY_OUTPUT_DIR: "/logs/agent",
        OPENAI_API_KEY: "secret-key",
        HOME: expect.stringMatching(/^\/opt\/evaluator-agent\/state\/native\/attempt-/),
        USERPROFILE: solve?.env.HOME,
        XDG_CONFIG_HOME: solve?.env.HOME + "/config",
        XDG_DATA_HOME: solve?.env.HOME + "/data",
        XDG_CACHE_HOME: expect.stringMatching(/^\/opt\/evaluator-agent\/state\/scratch\//),
        TMPDIR: expect.stringMatching(/^\/opt\/evaluator-agent\/state\/scratch\//),
        PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        SSL_CERT_FILE: "/opt/evaluator-agent/deepagents/home/lib/python3.12/site-packages/certifi/cacert.pem",
      });

      const installation = JSON.parse(await readFile(join(paths.execution, "installation.json"), "utf8"));
      expect(installation).toMatchObject({
        digest,
        harness: { name: "deepagents", versionRange: "*", actualVersion: "0.7.15" },
        imagePrepared: true,
        runtimeIdentity: "docker-image-identity",
      });
      expect(installation.preparationIdentity).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it("fails the probe when the image carries a different deepagents version", async () => {
    const digest = (await verifyResources(fixtureBundle,"deepagents")).digest;
    const { session } = fakeSession({ verifyDigest: digest, probeVersion: "0.7.14" });
    const solver = new DeepagentsSolver(fixtureBundle,
      { ...model },
      { value: "secret-key", reference: null },
      { installation: async () => ({ id: "fixture-runtime", files: [], commands: [], probes: [] }) },
      { environmentName: "docker" },
    );
    await solver.provenance(signal);
    const paths = { root: await mkdtemp(join(tmpdir(), "deepagents-docker-probe-")), execution: "" };
    paths.execution = join(paths.root, "agent");
    await mkdir(paths.execution, { recursive: true });
    try {
      await expect(solver.prepare(session, attemptContext(paths))).rejects.toMatchObject({
        code: "SOURCE_CHANGED",
      });
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it("rejects a verify digest that differs from the locked candidate", async () => {
    const { session } = fakeSession({ verifyDigest: "sha256:" + "0".repeat(64) });
    const solver = new DeepagentsSolver(fixtureBundle,
      { ...model },
      { value: "secret-key", reference: null },
      { installation: async () => ({ id: "fixture-runtime", files: [], commands: [], probes: [] }) },
      { environmentName: "docker" },
    );
    await solver.provenance(signal);
    const paths = { root: await mkdtemp(join(tmpdir(), "deepagents-docker-digest-")), execution: "" };
    paths.execution = join(paths.root, "agent");
    await mkdir(paths.execution, { recursive: true });
    try {
      await expect(solver.prepare(session, attemptContext(paths))).rejects.toMatchObject({
        code: "SOURCE_CHANGED",
      });
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });
});
