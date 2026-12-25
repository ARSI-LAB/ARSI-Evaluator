import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, vi } from "vitest";
import type { EnvironmentSession, ProcessHandle } from "../../src/core/contracts/environment.js";
import type { AttemptContext } from "../../src/core/contracts/component.js";
import { prepareHermes } from "../../src/runtimes/hermes/prepare.js";

function completed(stdout: string): ProcessHandle {
  return {
    stdout: (async function* () { yield Buffer.from(stdout); })(),
    stderr: (async function* () {})(),
    done: Promise.resolve({ code: 0, signal: null }),
    stop: async () => {},
  };
}

test.each([false, true])("Hermes Docker installs and solves in isolated homes (locked=%s)", async locked => {
  const root = await mkdtemp(join(tmpdir(), "hermes-prepare-"));
  const runtimeRoot = "/opt/evaluator-agent";
  const candidate = { digest: "sha256:fixture", harness: { name: "hermes", versionRange: "*", actualVersion: "0.21.6" } };
  const start = vi.fn<EnvironmentSession["start"]>(async command => {
    if (command.args[0]?.endsWith("hermes/assets/install.mjs")) return completed(JSON.stringify(candidate));
    return completed(command.executable === "cat" ? "{}\n" : "done\n");
  });
  const session: EnvironmentSession = {
    id: "container", workdir: "/app", executionOutputDir: "/logs/agent", validationOutputDir: "/logs/verifier", metadata: {},
    runtime: { root: runtimeRoot, stateRoot: `${runtimeRoot}/state`, persistent: false, identity: "pinned" },
    ...(locked && { modelEndpoint: { originEndpoint: "https://example.test/v1", baseUrl: "http://127.0.0.1:4100/v1" } }),
    start, upload: async () => {}, download: async () => {}, exportState: async () => { throw new Error("unexpected export"); },
    restoreState: async () => {}, dispose: async () => {},
  };
  const signal = new AbortController().signal;
  const context: AttemptContext = { key: { runId: "run", unitId: "task", attemptId: "try" }, signal,
    paths: { root, execution: join(root, "agent"), products: join(root, "artifacts"), validation: join(root, "verifier") } };
  try {
    const prepared = await prepareHermes({ path: resolve("tests/fixtures/harness-resources/hermes"), harnessVersion: "0.21.6",
      options: locked ? { webSearch: "disabled", webFetch: "disabled" } : { tools: "none" },
      model: { name: "fake", endpoint: "https://example.test/v1", api: "openai-completions", provider: null },
      auth: { value: "test-service-key", reference: null } }, session, context, candidate);
    expect((await prepared.solve({ id: "task", prompt: "hello" }, context)).finalText).toBe("done\n");
    const config = await readFile(join(context.paths.execution, "hermes-config.yaml"), "utf8");
    expect(config).toContain("base_url: ${OPENAI_BASE_URL}");
    expect(config).not.toContain("test-service-key");
    const install = start.mock.calls.find(([command]) => command.args[0]?.endsWith("hermes/assets/install.mjs"))?.[0];
    const solve = start.mock.calls.find(([command]) => command.executable === "bash")?.[0];
    expect(solve?.args[0]).toBe(`${runtimeRoot}/hermes/run-provisioned.sh`);
    expect(install?.env.HERMES_HOME).toBe(solve?.env.HERMES_HOME);
    expect(install?.env.HERMES_HOME).toBe(install?.args[2]);
    expect(install?.env.HERMES_HOME).not.toBe(`${runtimeRoot}/.hermes`);
    expect(solve?.env.HERMES_HOME).toMatch(/^\/opt\/evaluator-agent\/state\//);
    expect(solve?.env.HOME).toBe(solve?.env.HERMES_HOME);
    expect(solve?.env.EVALUATOR_HERMES_ENDPOINT).toBe(locked ? "http://127.0.0.1:4100/v1" : "https://example.test/v1");
    expect(JSON.stringify([solve?.args, solve?.env])).not.toContain("test-service-key");
    expect(JSON.parse(Buffer.from(solve?.input ?? []).toString("utf8"))).toEqual({ apiKey: "test-service-key", media: [] });
    const seed = start.mock.calls.find(([command]) => command.args.includes(runtimeRoot + "/.hermes/cache/uv"))?.[0];
    if (locked) {
      expect(seed?.args.at(-1)).toBe(solve?.env.HOME + "/cache/uv");
      expect(install?.env.UV_OFFLINE).toBe("1");
      expect(solve?.env.UV_OFFLINE).toBe("1");
      expect(solve?.args).toContain("terminal,file");
    } else {
      expect(seed).toBeUndefined();
      expect(install?.env.UV_OFFLINE).toBeUndefined();
    }
    for (const command of [install, solve]) {
      expect(command).toMatchObject({ inheritEnv: false, env: {
        HERMES_RUNTIME_DIR: `${runtimeRoot}/.hermes/tools`,
        UV_PYTHON_INSTALL_DIR: `${runtimeRoot}/.local/share/uv/python`,
      } });
    }
    await prepared.dispose?.(signal);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
