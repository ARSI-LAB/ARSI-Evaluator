import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("Hermes Docker install and solve use the provisioned tools under isolated homes", async () => {
  const root = await mkdtemp(join(tmpdir(), "hermes-prepare-"));
  const runtimeRoot = "/opt/evaluator-agent";
  const candidate = { digest: "sha256:fixture", harness: { name: "hermes", versionRange: "*", actualVersion: "0.21.6" } };
  const start = vi.fn<EnvironmentSession["start"]>(async command => {
    if (command.args.includes("verify")) return completed(JSON.stringify(candidate));
    if (command.args.includes("install")) return completed(JSON.stringify({ ...candidate,
      home: command.args[command.args.indexOf("--home") + 1], profile: "fixture", installationId: "fixture", reused: false }));
    return completed(command.executable === "cat" ? "{}\n" : "done\n");
  });
  const session: EnvironmentSession = {
    id: "container", workdir: "/app", executionOutputDir: "/logs/agent", validationOutputDir: "/logs/verifier", metadata: {},
    runtime: { root: runtimeRoot, stateRoot: `${runtimeRoot}/state`, persistent: false, identity: "pinned" },
    start, upload: async () => {}, download: async () => {}, exportState: async () => { throw new Error("unexpected export"); },
    restoreState: async () => {}, dispose: async () => {},
  };
  const signal = new AbortController().signal;
  const context: AttemptContext = { key: { runId: "run", unitId: "task", attemptId: "try" }, signal,
    paths: { root, execution: join(root, "agent"), products: join(root, "artifacts"), validation: join(root, "verifier") } };
  try {
    const prepared = await prepareHermes({ path: "fixture", harnessVersion: "0.21.6", options: { tools: "none" },
      model: { name: "fake", endpoint: "https://example.test/v1", api: "openai-completions", provider: null },
      auth: { value: "", reference: null } }, session, context, candidate);
    expect((await prepared.solve({ id: "task", prompt: "hello" }, context)).finalText).toBe("done\n");
    const install = start.mock.calls.find(([command]) => command.args.includes("install"))?.[0];
    const solve = start.mock.calls.find(([command]) => command.executable === "bash")?.[0];
    expect(solve?.args[0]).toBe(`${runtimeRoot}/hermes/run-provisioned.sh`);
    expect(install?.env.HERMES_HOME).toBe(`${runtimeRoot}/.hermes`);
    expect(solve?.env.HERMES_HOME).toMatch(/^\/opt\/evaluator-agent\/state\//);
    expect(solve?.env.HOME).toBe(solve?.env.HERMES_HOME);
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
