import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test, vi } from "vitest";
import type { AttemptContext } from "../../src/core/contracts/component.js";
import type { EnvironmentSession, RuntimeInstallation } from "../../src/core/contracts/environment.js";
import { harness } from "../fixtures/engine/fakes.js";
import { runEngine } from "../../src/application/run-engine.js";
import { submitRetry } from "../../src/application/retry-control/mailbox.js";
import { consumeDsh } from "../../src/runtimes/dsh/protocol.js";
import { dshStream, interruptedResponse } from "../fixtures/engine/dsh-stream.js";
import type { JsonValue } from "../../src/core/contracts/task.js";
import { executionAccess } from "../../src/core/validation/environment-access.js";
import { runDockerCommand } from "../../src/infrastructure/containers/command.js";
import { DockerRuntime } from "../../src/infrastructure/containers/runtime.js";
import { PINNED_NODE_IMAGE } from "../../src/infrastructure/containers/runtime-contract.js";
import { DockerEnvironment } from "../../src/plugins/environments/docker/environment.js";
import { prepareDeepagentsDocker } from "../../src/runtimes/deepagents/prepare.js";
import { inspect as graph } from "../../src/runtimes/deepagents/assets/resources.mjs";
import { prepareDsh } from "../../src/runtimes/dsh/prepare.js";
import { inspect as dsh } from "../../src/runtimes/dsh/assets/resources.mjs";
import { prepareHermes } from "../../src/runtimes/hermes/prepare.js";
import { inspect as hermes } from "../../src/runtimes/hermes/assets/resources.mjs";
import { prepareJiuwenswarmDocker } from "../../src/runtimes/jiuwenswarm/prepare.js";
import { inspect as jiuwenswarm } from "../../src/runtimes/jiuwenswarm/assets/resources.mjs";
import { preparePi } from "../../src/runtimes/pi/prepare.js";
import { inspect as pi } from "../../src/runtimes/pi/assets/resources.mjs";
import { stagingFiles } from "../../src/runtimes/shared/runtime-files.js";
import { cliOutput } from "../../src/runtimes/shared/runtime-process.js";

const adapters = {
  dsh: [dsh, prepareDsh], hermes: [hermes, prepareHermes], jiuwenswarm: [jiuwenswarm, prepareJiuwenswarmDocker],
  pi: [pi, preparePi], deepagents: [graph, prepareDeepagentsDocker],
} as const;
type Harness = keyof typeof adapters;
const names = Object.keys(adapters) as Harness[];
const executable = process.env.EVALUATOR_TEST_DOCKER_EXECUTABLE ?? "docker";
const docker = async (args: string[]) => (await runDockerCommand(executable, args, { signal: AbortSignal.timeout(60_000) })).stdout.trim();

// Run the real adapters and installers offline. Replace only native package probes
// and plugin activation commands, so this test needs no model or package index.
async function fixture(root: string): Promise<RuntimeInstallation> {
  const entries = new Map<string, string>();
  for (const name of names) {
    const packages = name === "pi" ? ["ignore"] : name === "jiuwenswarm" ? ["yaml"] : [];
    const url = new URL("../../src/runtimes/" + name + "/assets/install.mjs", import.meta.url);
    for (const { source, target } of await stagingFiles(url, packages)) entries.set(target, source);
  }
  const files: RuntimeInstallation["files"] = Array.from(entries, ([target, source]) => ({ target, source }));
  for (const [target, output] of [
    ["dsh-test.mjs", ""], ["hermes-agent/.hermes/bin/hermes", ""],
    ["deepagents/home/bin/python", "0.7.15"], ["jiuwenswarm/home/bin/python", "jiuwenswarm-process-cli"],
  ] as const) {
    const source = join(root, "fixture-" + files.length);
    await writeFile(source, "#!/usr/local/bin/node\nconsole.log(" + JSON.stringify(output) + ");\n", { mode: 0o755 });
    files.push({ source, target, executable: true });
  }
  return { id: randomUUID(), files, commands: [], probes: [] };
}

async function stage(name: Harness, value: string, session: EnvironmentSession, context: AttemptContext) {
  const path = join(context.paths.root, "input");
  const put = async (file: string, text: string) => {
    await mkdir(dirname(join(path, file)), { recursive: true });
    await writeFile(join(path, file), text);
  };
  if (name === "deepagents") {
    await put("langgraph.json", JSON.stringify({ graphs: { agent: "agent.py:build_agent_for_run" } }));
    await put("agent.py", "def build_agent_for_run(): pass");
  }
  if (value) {
    await put("skills/demo/SKILL.md", value);
    await put(".git/excluded", "never staged");
    if (name === "jiuwenswarm") await put("initial-memory/MEMORY.md", value);
    if (name === "pi") await put("AGENTS.md", value);
    else if (name !== "deepagents") await put("plugins/test/package.json", JSON.stringify({ name: "test", value }));
  }
  const [inspect, prepare] = adapters[name];
  const source = value || name === "deepagents" ? path : undefined;
  const candidate = await inspect(source);
  const started = vi.spyOn(session, "start");
  const solver = await prepare({
    path: source, harnessVersion: undefined, piArtifactDigest: undefined, dshEntry: "dsh-test.mjs",
    model: { name: "fixture", api: "openai-completions", endpoint: "http://model.invalid/v1", provider: null },
    auth: { value: "test", reference: null }, options: { environmentName: "docker" },
  }, session, context, candidate);
  const install = started.mock.calls.find(([spec]) => spec.args[0]?.endsWith("/assets/install.mjs"))?.[0];
  started.mockRestore();
  if (!install?.env?.HOME) throw new Error("Missing native HOME: " + name);
  const receipt = JSON.parse(await readFile(join(context.paths.execution, "installation.json"), "utf8"));
  expect(receipt.digest).toBe(candidate.digest);
  return { solver, env: install.env, location: install.args[1] ?? "", digest: candidate.digest };
}

const probe = String.raw`
const fs = require("node:fs"), assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const [name, root, value, token, mode] = process.argv.slice(1);
const home = process.env.HOME;
assert.equal(home, process.env.USERPROFILE);
assert.match(home, /^\/opt\/evaluator-agent\/state\/native\//);
const workspace = home + "/agent/workspace";
const base = { jiuwenswarm: workspace, pi: home + "/agent", deepagents: root }[name] ?? home;
const read = path => fs.existsSync(path) ? fs.readFileSync(path, "utf8") : "";
assert.equal(read(base + "/skills/demo/SKILL.md"), value);
if (root) assert(!fs.existsSync(root + "/.git"));
if (name === "jiuwenswarm") assert.equal(read(workspace + "/memory/MEMORY.md"), value);
if (name === "pi") assert.equal(read(base + "/AGENTS.md"), value);
if (["hermes", "dsh", "jiuwenswarm"].includes(name)) {
  const files = fs.readdirSync(home, { recursive: true }).filter(p => p.endsWith("test/package.json"));
  assert.equal(files.length, value ? 1 : 0);
  if (value) assert.equal(JSON.parse(read(home + "/" + files[0])).value, value);
}
const paths = [home, ...["XDG_DATA_HOME","XDG_CONFIG_HOME","XDG_CACHE_HOME","XDG_STATE_HOME","TMPDIR"].map(k => process.env[k]),
  "/tmp", process.cwd(), "/logs/agent", "/opt/evaluator-agent/state"];
for (const dir of paths) {
  assert(dir);
  const file = dir + "/previous-attempt";
  if (mode === "write") { assert(!fs.existsSync(file)); fs.writeFileSync(file, token, { flag: "wx" }); }
  assert.equal(read(file), token);
}
for (const dir of ["sessions", "plugins"]) {
  const file = home + "/" + dir + "/active";
  if (mode === "write") { fs.mkdirSync(home + "/" + dir,{recursive:true}); fs.writeFileSync(file,token,{flag:"wx"}); }
  assert.equal(read(file),token);
}
const db = new DatabaseSync(home + "/test-memory.db");
if (mode === "write") {
  db.exec("CREATE TABLE memory(value TEXT)");
  db.prepare("INSERT INTO memory VALUES (?)").run(token);
}
assert.deepEqual(db.prepare("SELECT value FROM memory").all().map(row => row.value), [token]);
db.close();
`;

test.skipIf(process.env.EVALUATOR_TEST_DOCKER !== "1")(
  "five simultaneous native staging adapters isolate A, B, C, baseline and retry on one solver image",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "solver-isolation-"));
    const signal = AbortSignal.timeout(540_000);
    vi.stubEnv("EVALUATOR_CACHE_DIR", join(root, "cache"));
    const runId = randomUUID();
    let builds = 0;
    const runtime = new DockerRuntime((args, options) => {
      if (args[0] === "build") builds++;
      return runDockerCommand(executable, args, options);
    });
    const installation = await fixture(root);
    const environment = new DockerEnvironment({ dockerExecutable: executable });
    const containers = new Set<string>();
    const images = new Set<string>();
    const digests = new Map(names.map(name => [name, new Set<string>()]));
    const tags = new Set<string>();
    try {
      let last: JsonValue | undefined;
      const rounds = ["A", "B", "C", "", "A"].map(value => ({ value, solvers: names }));
      // Identical inputs force the same native paths, catching accidental shared
      // homes or memory stores even when distinct candidates would not collide.
      rounds.push({ value: "A", solvers: names.map(() => "jiuwenswarm") });
      for (const { value, solvers } of rounds) {
        const prepared = await runtime.prepare(PINNED_NODE_IMAGE, [], signal, undefined, undefined, installation);
        tags.add(prepared.image);
        const launchImage = await docker(["image", "inspect", prepared.image, "--format", "{{.Id}}"]);
        if (!prepared.installation) throw new Error("Missing fixture installation");
        const receipt = { kind: "docker", platform: "linux/amd64", launchImage, gatewayImage: null, gatewayDigest: null, serviceImages: {},
          baseImage: { reference: PINNED_NODE_IMAGE, pinnedReference: PINNED_NODE_IMAGE, id: prepared.baseDigest },
          runtime: { ...prepared }, solverImage: { image: prepared.image, digest: prepared.digest, runtime: prepared.installation } };
        last = receipt;
        let ready = 0;
        const allWritten = Promise.withResolvers<void>();
        const outcomes = await Promise.allSettled(solvers.map(async name => {
          const attemptId = randomUUID();
          const key = { runId, unitId: name, attemptId };
          const folder = join(root, attemptId);
          const paths = { root: folder, execution: join(folder, "agent"), validation: join(folder, "verifier"), products: join(folder, "artifacts") };
          await mkdir(folder);
          await writeFile(join(folder, "allocation.json"), JSON.stringify({ key }));
          const session = await environment.prepare({
            image: PINNED_NODE_IMAGE, prepared: receipt, workdir: "/workspace", initialFiles: [], runtime: [],
          }, paths, executionAccess, signal);
          try {
            expect(containers.has(session.id)).toBe(false);
            containers.add(session.id);
            images.add(await docker(["inspect", session.id, "--format", "{{.Image}}"]));
            const candidate = await stage(name, value, session, { key, paths, signal });
            try {
              digests.get(name)?.add(candidate.digest);
              const run = (script: string, mode: string, active = signal) => cliOutput(session.start.bind(session), {
                executable: "node", cwd: session.workdir, env: candidate.env, inheritEnv: false, input: null,
                args: ["-e", script, name, candidate.location, value, attemptId, mode],
              }, active);
              await run(probe, "write");
              if (++ready === solvers.length) allWritten.resolve();
              await allWritten.promise;
              await run(probe, "check");
              if (value === "B" && name === "jiuwenswarm") {
                const memory = "process.env.HOME + '/agent/workspace/memory/MEMORY.md'";
                await run("require('fs').writeFileSync(" + memory + ", 'updated')", "");
                await candidate.solver.dispose?.(signal);
                if (!session.resumePublicAccess) throw new Error("Missing Docker step transition");
                await session.resumePublicAccess(undefined, signal);
                const next = await stage(name, value, session, { key, paths, signal });
                try {
                  expect(next.location).not.toBe(candidate.location);
                  expect(next.env.HOME).toBe(candidate.env.HOME);
                  expect(await run("console.log(require('fs').readFileSync(" + memory + ", 'utf8'))", "")).toBe("updated\n");
                } finally { await next.solver.dispose?.(signal); }
              }
              if (value === "C" && name === "dsh")
                await expect(run("process.exit(17)", "")).rejects.toThrow(/17/u);
              if (value === "C" && name === "jiuwenswarm") {
                const deadline = AbortSignal.timeout(1500);
                await expect(run("setInterval(() => {}, 30000)", "", deadline)).rejects.toThrow();
                expect(deadline.aborted).toBe(true);
              }
            } finally {
              await candidate.solver.dispose?.(AbortSignal.timeout(15_000));
            }
          } finally {
            await session.dispose(AbortSignal.timeout(60_000));
          }
        }).map(promise => promise.catch(error => {
          allWritten.resolve();
          throw error;
        })));
        const errors = outcomes.flatMap(outcome => outcome.status === "rejected" ? [outcome.reason] : []);
        if (errors.length) throw new AggregateError(errors, errors.map(String).join("\n"));
      }
      expect(containers.size).toBe(30);
      expect(builds).toBe(1);
      expect(tags.size).toBe(1);
      expect(images.size).toBe(1);
      if (!last) throw new Error("Missing runtime receipt");
      await recovery(root, last, signal);
      for (const digestsForHarness of digests.values()) expect(digestsForHarness.size).toBe(4);
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
      if (tags.size) await docker(["image", "rm", "--no-prune", ...tags]);
    }
  }, 620_000,
);

// Exercise the real scheduler, durable local store and Docker lifecycle with
// deterministic solver outcomes. Only the failed unit may run on offline retry.
async function recovery(root: string, prepared: JsonValue, signal: AbortSignal) {
  const value = harness(root);
  const { components, config } = value;
  const attempts = new Map<string, string[]>();
  const images = new Set<string>();
  config.experiment.environment.name = "docker";
  config.experiment.run.timeoutSeconds = 90;
  config.experiment.run.onError = "continue";
  components.environment = new DockerEnvironment({
    dockerExecutable: executable, runtimeState: { storage: "tmpfs", size: "16MiB" },
  });
  const prepare = components.benchmark.prepare.bind(components.benchmark);
  components.benchmark.prepare = async (...args) => {
    const task = await prepare(...args);
    return { ...task, solveEnv: { image: PINNED_NODE_IMAGE, prepared, workdir: "/workspace", initialFiles: [], runtime: [] },
      ...(task.id === "c" && { phaseTimeoutSeconds: { solve: 12 } }) };
  };
  const original = components.solver.solve.bind(components.solver);
  components.solver.solve = async (input, session, context) => {
    const ids = attempts.get(input.id) ?? [];
    attempts.set(input.id, ids);
    ids.push(session.id);
    images.add(await docker(["inspect", session.id, "--format", "{{.Image}}"]));
    const candidate = await stage("dsh", "locked", session, context);
    try {
      await cliOutput(session.start.bind(session), {
        executable: "node", cwd: session.workdir, env: candidate.env, inheritEnv: false, input: null,
        args: ["-e", probe, "dsh", candidate.location, "locked", context.key.attemptId, "write"],
      }, context.signal);
      if (input.id === "a" && ids.length === 1) return consumeDsh(dshStream(interruptedResponse), context, "fixture-key");
      if (input.id === "b" && ids.length === 1) throw new Error("ECONNRESET");
      if (input.id === "c") {
        await original(input, session, context); // leave a complete ATIF and session before the solve times out
        await cliOutput(session.start.bind(session), {
          executable: "node", cwd: session.workdir, env: candidate.env, inheritEnv: false, input: null,
          args: ["-e", "require('fs').writeFileSync('/logs/agent/model-usage.json', JSON.stringify({requests: 3,reported: 2,usage:{inputTokens:600,outputTokens:60}})); setInterval(() => {}, 60000)"],
        }, context.signal);
      }
      return original(input, session, context);
    } finally {
      await candidate.solver.dispose?.(AbortSignal.timeout(15_000));
    }
  };
  try {
    const first = await runEngine({ ...value, signal });
    expect(Object.fromEntries([...attempts].map(([id, ids]) => [id, ids.length])),
      JSON.stringify(first.records.map(record => record.errors))).toEqual({ a: 2, b: 1, c: 1 });
    const timeout = first.records.find(record => record.key.unitId === "c");
    if (!timeout) throw new Error("Missing timed-out solve");
    expect(timeout.errors).toContainEqual(expect.objectContaining({ code: "SOLVER_AGENT_TIMEOUT" }));
    expect(timeout.assessment.status).toBe("valid");
    expect(timeout.accounting).toMatchObject({ complete: false, observations: expect.arrayContaining([
      expect.objectContaining({ id: "totalTokens", value: 660, complete: false }),
    ]) });
    expect(timeout.collection.groups["execution-trace"]?.status).toBe("complete");
    const runRoot = join(config.experiment.output.directory, first.run.runId);
    await components.store.close();
    expect((await submitRetry(runRoot, { requestId: "retry-b", unitIds: ["b"] })).request.status).toBe("pending");
    const resumed = await runEngine({ ...value, resumeDirectory: runRoot, retryUnitIds: ["b"], retryRequestId: "retry-b", signal });
    expect(resumed.attemptHistory).toHaveLength(5);
    expect(attempts.get("a")).toHaveLength(2);
    expect(attempts.get("b")).toHaveLength(2);
    expect(attempts.get("c")).toHaveLength(1);
    expect(new Set([...attempts.values()].flat()).size).toBe(5);
    expect(images.size).toBe(1);
    expect(resumed.records.filter(record => record.assessment.status === "valid").map(row => row.key.unitId).sort())
      .toEqual(["a", "b", "c"]);
  } finally {
    await value.dispose();
  }
}
