import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import { CustomSolver } from "../../src/domains/harness/solvers/custom.js";
import { DifySolver } from "../../src/domains/harness/solvers/dify.js";
import { SimpleAgentSolver } from "../../src/domains/harness/solvers/simpleagent.js";
import { parseCustomRuntime } from "../../src/runtimes/custom/runtime.js";
import { parseInvocation } from "../../src/runtimes/custom/protocol.js";
import { nativeState } from "../../src/runtimes/shared/native-state.js";
import { attemptHome } from "../../src/runtimes/shared/preparation-state.js";
import { cliOutput } from "../../src/runtimes/shared/runtime-process.js";
import { difyRunner } from "../../src/runtimes/dify/runtime.js";
import { DockerSession } from "../../src/plugins/environments/docker/session.js";
import { DockerRuntime } from "../../src/infrastructure/containers/runtime.js";
import { PINNED_NODE_IMAGE, type DockerCommand } from "../../src/infrastructure/containers/runtime-contract.js";
import { runDockerCommand } from "../../src/infrastructure/containers/command.js";

// Test the production adapters with a small Pi runner double, a custom CLI and
// the real Dify runner backed by a controlled workflow on container loopback.
const check = `
import fs from "node:fs";
import assert from "node:assert/strict";
const { HOME, USERPROFILE, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_CACHE_HOME, XDG_STATE_HOME, TMPDIR } = process.env;
assert.equal(process.getuid(), 1001);
assert.equal(HOME, USERPROFILE);
for (const name of ["native", "scratch"]) {
  const parent = fs.lstatSync("/opt/evaluator-agent/state/" + name);
  assert.ok(parent.isDirectory());
  assert.equal(parent.uid, 0);
  assert.equal(parent.mode & 0o7777, 0o1777);
}
assert.ok(HOME.startsWith("/opt/evaluator-agent/state/native/attempt-"));
for (const dir of [HOME, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_CACHE_HOME, XDG_STATE_HOME, TMPDIR]) {
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  fs.writeFileSync(dir + "/private-marker", "one", {flag:"wx"});
}
assert.ok(XDG_CONFIG_HOME.startsWith(HOME + "/"));
assert.ok(XDG_DATA_HOME.startsWith(HOME + "/"));
assert.ok(XDG_CACHE_HOME.startsWith("/opt/evaluator-agent/state/scratch/"));
assert.ok(XDG_STATE_HOME.startsWith("/opt/evaluator-agent/state/scratch/"));
assert.ok(TMPDIR.startsWith("/opt/evaluator-agent/state/scratch/"));
assert.notEqual(fs.statfsSync(TMPDIR).type, 0x01021994);
`;
const custom = check + `
assert.equal(process.env.ARSI_STATE_DIR, HOME);
const skills = process.env.ARSI_SKILLS_DIR;
assert.notEqual(fs.statfsSync(skills).type, 0x01021994);
assert.equal(fs.readFileSync(skills + "/demo/SKILL.md", "utf8"), fs.readFileSync(0, "utf8").trim());
console.log(HOME);
`;
const simple = check + `
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const candidate = input.piResourcesDir;
assert.ok(candidate.startsWith("/opt/evaluator-agent/state/candidate-"));
assert.notEqual(fs.statfsSync(candidate).type, 0x01021994);
const settings = JSON.parse(fs.readFileSync(candidate + "/settings.json", "utf8"));
assert.equal(fs.statfsSync(HOME).type === 0x01021994, settings.marker === "tmpfs");
console.log(JSON.stringify({ schemaVersion:1, type:"result", result:{
  finalText: settings.marker + ":" + HOME, usage:{inputTokens:null,outputTokens:null,totalTokens:null}
} }));
`;
const workflow = check + `
import { createServer } from "node:http";
const server = createServer((req, res) => {
  assert.equal(req.url, "/v1/workflows/run");
  res.writeHead(200, {"Content-Type":"text/event-stream"});
  for (const event of [
    { event:"workflow_started", data:{id:"controlled"} },
    { event:"workflow_finished", data:{id:"controlled", status:"succeeded", outputs:{report:HOME}} },
  ]) res.write("data: " + JSON.stringify(event) + "\\n\\n");
  res.end();
  server.close();
});
await new Promise(resolve => server.listen(4991, "127.0.0.1", resolve));
await import("./real-runner.mjs");
`;

test.skipIf(process.env.EVALUATOR_TEST_DOCKER !== "1")(
  "non-root Custom, SimpleAgent and Dify separate native state from disk-backed candidates, cache and evidence",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "evaluator-state-"));
    const signal = AbortSignal.timeout(180_000);
    const executable = process.env.EVALUATOR_TEST_DOCKER_EXECUTABLE ?? "docker";
    const run: DockerCommand = (args, options) => runDockerCommand(executable, args, options);
    const runtime = new DockerRuntime(run);
    const project = join(root, "custom");
    const model = { name: "fixture", api: "openai-completions", provider: null, endpoint: "http://127.0.0.1:4991" };
    const auth = { value: "controlled", reference: null };
    const homes = new Set<string>();
    let image: string | undefined;
    try {
      vi.stubEnv("DIFY_APP_API_KEY", "controlled-app");
      await mkdir(project);
      await writeFile(join(project, "agent.mjs"), custom);
      await writeFile(join(root, "simple.mjs"), simple);
      await writeFile(join(root, "workflow.mjs"), workflow);
      const createCli = (revision: string) => new CustomSolver({
        runtime: parseCustomRuntime({ path: project, entry: { executable: "node", args: ["agent.mjs"] } }),
        invocation: parseInvocation(undefined), resources: undefined,
      }, { configDirectory: root, environmentName: "docker", services: {}, resolvePath: String },
      { digest: revision, skills: [{ name: "demo", text: revision }] });
      const script = await createCli("container").runtimeInstallation(signal);
      const prepared = await runtime.prepare(PINNED_NODE_IMAGE, [], signal, undefined, undefined, {
        id: randomUUID(), commands: [], probes: [], files: [
          ...script.files,
          { source: join(root, "workflow.mjs"), target: "dify/runner.mjs" },
          { source: difyRunner, target: "dify/real-runner.mjs" },
          { source: join(root, "simple.mjs"), target: "dist/runtimes/pi/runner.js" },
          { source: dirname(fileURLToPath(import.meta.resolve("ignore"))), target: "node_modules/ignore" },
          ...["pi/assets/resources.mjs", "shared/resource-tree.mjs"].map(target => ({
            source: join(import.meta.dirname, "../../src/runtimes", target), target,
          })),
        ],
      });
      image = prepared.image;
      if (!prepared.installation) throw Error("No prepared runtime");
      for (const storage of ["container", "tmpfs"]) {
        const id = (await run(["run", "--detach", "--network", "none", "--user", "1001:1002",
          ...(storage === "tmpfs" ? ["--tmpfs", "/opt/evaluator-agent/state/native:rw,size=16m,mode=1777"] : []),
          "--entrypoint", "node", image, "-e", "setInterval(()=>{},60000)"], { signal })).stdout.trim();
        const identity = { reference: image, id: prepared.digest };
        const session = new DockerSession(id, "/tmp", "/tmp/evidence", "/tmp/verifier", executable, run, {
          containerId: id, executionOwner: { uid: 1001, gid: 1002 }, kind: "docker", materials: "public",
          platform: "linux/amd64", installation: prepared.installation, runtimes: [],
          platformResolution: { platform: "linux/amd64", source: "native", nativePlatform: "linux/amd64", execution: "native" },
          baseImage: identity, derivedImage: identity, resources: {
            requested: { cpus: null, memory: null, storage: null }, effective: { cpus: null, memoryBytes: null, storage: { enforced: false } },
          },
        }, [], async () => {});
        const pi = new SimpleAgentSolver(model, auth, { settings: { marker: storage } });
        const dify = new DifySolver(undefined, model, auth, undefined, { dify: { baseUrl: model.endpoint, appId: "fixture" } });
        const task = { id: "question", prompt: "hello" };
        const context = async (solver: string) => {
          const execution = join(root, storage, solver);
          await mkdir(execution, { recursive: true });
          return { key: { runId: "run", unitId: task.id, attemptId: storage }, signal,
            paths: { root, execution, products: join(root, "products"), validation: join(root, "validation") } };
        };
        try {
          const cli = createCli(storage);
          expect(await cli.runtimeInstallation(signal)).toEqual(script);
          const one = await cli.solve({ ...task, prompt: storage }, session, await context("custom"));
          const two = await pi.solve(task, session, await context("simpleagent"));
          expect(two.finalText).toMatch(new RegExp("^" + storage + ":/opt/"));
          const active = await context("dify");
          const remote = await dify.prepare(session, active);
          try {
            const three = await remote.solve(task, active);
            homes.add(one.finalText);
            homes.add(two.finalText.slice(storage.length + 1));
            homes.add(three.finalText);
          } finally { await remote.dispose?.(signal); }
          await run(["exec", id, "test", "-s", "/tmp/evidence/dify-run-trace.jsonl"], { signal });
          // Multi-step tasks keep the container's writable layer through stops.
          if (storage === "container") {
            await run(["exec", "--user", "0:0", id, "mkdir", "-p", "/logs/agent", "/logs/verifier"], { signal });
            await checkChangingUsers(session, signal);
          }
        } finally {
          await Promise.all([pi.dispose(), dify.dispose(), session.dispose(AbortSignal.timeout(30_000))]);
        }
      }
      expect(homes.size).toBe(6);
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
      if (image) await run(["image", "rm", "--no-prune", image], { signal: AbortSignal.timeout(30_000) });
    }
  }, 240_000,
);

async function checkChangingUsers(session: DockerSession, signal: AbortSignal) {
  const open = async (expectedUid: number, reuse: boolean) => {
    expect(session.metadata.executionOwner.uid).toBe(expectedUid);
    const home = await attemptHome(session, signal, "same-identity");
    await cliOutput(session.start.bind(session), {
      executable: "node", cwd: session.workdir, env: home.env, input: null, inheritEnv: false,
      args: ["-e", `
        const fs = require("node:fs"), assert = require("node:assert/strict");
        assert.equal(process.getuid(), Number(process.argv[1]));
        for (const name of ["HOME","TMPDIR","XDG_CONFIG_HOME","XDG_CACHE_HOME","XDG_DATA_HOME","XDG_STATE_HOME"]) {
          const file = process.env[name] + "/step";
          if (process.argv[2] === "true") assert.equal(fs.readFileSync(file,"utf8"), process.argv[1]);
          else fs.writeFileSync(file, process.argv[1], { flag: "wx" });
        }
      `, String(expectedUid), String(reuse)],
    }, signal);
    return home.state;
  };
  const first = await open(1001, false);
  const other = (identity: string) => nativeState("/opt/evaluator-agent/state", false, session.metadata, { identity });
  const linked = other("linked");
  const occupied = other("occupied");
  await session.resumePublicAccess(undefined, signal, { public: "node" });
  const second = await open(1000, false);
  expect(second).not.toBe(first);
  // The other user can create entries under both sticky parents. Never
  // follow a symlink or accept a directory belonging to a different UID.
  await cliOutput(session.start.bind(session), {
    executable: "node", cwd: session.workdir, env: {}, input: null, inheritEnv: false,
    args: ["-e", `
      const fs = require("node:fs");
      fs.symlinkSync(process.argv[1], process.argv[2]);
      fs.mkdirSync(require("node:path").dirname(process.argv[3]));
    `, first, linked.state, occupied.env.TMPDIR],
  }, signal);
  await session.resumePublicAccess(undefined, signal);
  expect(await open(1001, true)).toBe(first);
  for (const identity of ["linked", "occupied"]) {
    await expect(attemptHome(session, signal, identity)).rejects.toThrow(/Invalid private state/);
  }
}
