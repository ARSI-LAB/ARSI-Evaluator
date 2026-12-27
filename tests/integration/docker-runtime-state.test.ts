import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { executionAccess } from "../../src/core/validation/environment-access.js";
import { dockerAttemptLabels } from "../../src/infrastructure/containers/attempt-labels.js";
import { runDockerCommand } from "../../src/infrastructure/containers/command.js";
import { recoverDockerAttempts } from "../../src/infrastructure/containers/recovery.js";
import { PINNED_NODE_IMAGE, type DockerCommand } from "../../src/infrastructure/containers/runtime-contract.js";
import { createModelGateway, GATEWAY_SOCKET_TARGET } from "../../src/infrastructure/network/model-gateway.js";
import { DockerEnvironment, rethrowPreparationFailure } from "../../src/plugins/environments/docker/environment.js";

const enabled = process.env.EVALUATOR_TEST_DOCKER === "1";
const docker = async (args: string[]) => (await runDockerCommand(process.env.EVALUATOR_TEST_DOCKER_EXECUTABLE ?? "docker",
  args, { signal: AbortSignal.timeout(90_000) })).stdout.trim();

async function anonymousVolume(id: string) {
  const name = await docker(["inspect", id, "--format", '{{range .Mounts}}{{if eq .Destination "/anonymous"}}{{.Name}}{{end}}{{end}}']);
  expect(name).toMatch(/^[a-f0-9]{64}$/u);
  return name;
}

test.skipIf(!enabled)("non-root Docker and Compose isolate native tmpfs and retain evidence through a stop", async () => {
  const directory = await mkdtemp(join(tmpdir(), "evaluator-state-"));
  vi.stubEnv("EVALUATOR_CACHE_DIR", join(directory, "cache"));
  const image = "evaluator-native-state:" + randomUUID();
  const platform = "linux/amd64";
  let built = false;
  try {
    await writeFile(join(directory, "Dockerfile"), [
      "FROM " + PINNED_NODE_IMAGE,
      "RUN mkdir -p /opt/evaluator /opt/evaluator-agent/state/native /opt/evaluator-agent/state/scratch" +
        " && chmod 1777 /opt/evaluator-agent/state /opt/evaluator-agent/state/native /opt/evaluator-agent/state/scratch",
      "COPY --chmod=0444 idle.mjs /opt/evaluator/docker-process.mjs", "USER node", "VOLUME /anonymous",
    ].join("\n"));
    await writeFile(join(directory, "idle.mjs"), "setInterval(() => {}, 60000);");
    await docker(["build", "--pull=false", "--network=none", "--platform", platform, "-t", image, directory]);
    built = true;
    const launchImage = await docker(["image", "inspect", image, "--format", "{{.Id}}"]);
    const digest = await docker(["image", "inspect", "--platform", platform, image, "--format", "{{.Id}}"]);
    const installation = { root: "/opt/evaluator-agent", stateRoot: "/opt/evaluator-agent/state", persistent: false, identity: "fixture" };
    const prepared = { kind: "docker", platform, launchImage, gatewayImage: null, gatewayDigest: null, serviceImages: {},
      baseImage: { reference: image, pinnedReference: launchImage, id: digest }, runtime: { image, digest, baseDigest: digest, runtimes: [] },
      solverImage: { image, digest, runtime: installation } };
    const environment = new DockerEnvironment({ runtimeState: { storage: "tmpfs", size: "16MiB" },
      dockerExecutable: process.env.EVALUATOR_TEST_DOCKER_EXECUTABLE ?? "docker" });
    for (const mode of ["standalone", "compose", "multi-step"]) {
      const root = join(directory, mode);
      const paths = { root, execution: join(root, "agent"), validation: join(root, "verifier"), products: join(root, "artifacts") };
      await mkdir(root);
      await writeFile(join(root, "allocation.json"), JSON.stringify({ key: { runId: randomUUID(), unitId: "task", attemptId: mode } }));
      const preserve = mode === "multi-step";
      const session = await environment.prepare({ image, prepared, runtime: [], workdir: "/workspace", initialFiles: [],
        preserveRuntimeState: preserve, ...(mode === "compose" && { services: { main: { image: null, properties: {} } } }),
      }, paths, executionAccess, AbortSignal.timeout(60_000));
      let volume: string;
      try {
        volume = await anonymousVolume(session.id);
        const probe = await docker(["exec", session.id, "node", "-e", [
          "const fs=require('fs'), state='/opt/evaluator-agent/state', home=state+'/native';",
          "for (const dir of [home,state+'/scratch']) require('assert').equal(fs.lstatSync(dir).mode & 0o7777,0o1777);",
          "fs.writeFileSync(home+'/session','test');",
          "fs.copyFileSync('/usr/bin/true',home+'/tool'); require('child_process').execFileSync(home+'/tool');",
        "fs.writeFileSync(state+'/candidate','persist'); fs.writeFileSync('/workspace/submission','persist');",
          "fs.writeFileSync('/logs/agent/checkpoint','usage');",
          "const info=fs.statfsSync(home); console.log(JSON.stringify([process.getuid(),info.type,info.blocks*info.bsize]));",
        ].join("")]);
        const [uid, type, capacity] = JSON.parse(probe);
        expect(uid).toBeGreaterThan(0);
        expect(type === 0x01021994).toBe(!preserve);
        if (!preserve) expect(capacity).toBe(16 * 1024 ** 2);
        expect(session.metadata).toMatchObject({ runtimeState: { storage: preserve ? "container" : "tmpfs" } });
        await session.quiesce?.(AbortSignal.timeout(30_000));
        const after = await docker(["exec", session.id, "node", "-e", [
          "const fs=require('fs'); console.log(JSON.stringify([fs.existsSync('/opt/evaluator-agent/state/native/session'),",
          "fs.readFileSync('/opt/evaluator-agent/state/candidate','utf8'),fs.readFileSync('/workspace/submission','utf8')]));",
        ].join("")]);
        expect(JSON.parse(after)).toEqual([preserve, "persist", "persist"]);
      } finally { await session.dispose(AbortSignal.timeout(60_000)); }
      expect(await readFile(join(paths.execution, "checkpoint"), "utf8")).toBe("usage");
      await expect(docker(["volume", "inspect", volume])).rejects.toThrow(/no such volume/iu);
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
    if (built) await docker(["image", "rm", "--no-prune", image]);
  }
}, 240_000);

test.skipIf(!enabled)("failed preparation and interrupted attempts remove only anonymous volumes", async () => {
  const key = { runId: randomUUID(), unitId: "task", attemptId: "recovery" };
  const named = "evaluator-kept-" + randomUUID();
  const command: DockerCommand = async (args, options) => {
    const response = await runDockerCommand(process.env.EVALUATOR_TEST_DOCKER_EXECUTABLE ?? "docker", args, options);
    // The daemon did remove the container and its anonymous volume, but the
    // client timed out before receiving that acknowledgement.
    if (args[0] === "rm") throw new Error("Lost Docker removal reply");
    return response;
  };
  await docker(["volume", "create", named]);
  try {
    for (const failure of ["prepare", "interrupted"]) {
      const id = await docker(["create", "--network", "none", "--pull", "never", "--volume", "/anonymous",
        "--volume", named + ":/named", ...Object.entries(dockerAttemptLabels(key, "solve")).flatMap(([k, v]) => ["--label", k + "=" + v]),
        PINNED_NODE_IMAGE, "node", "-e", "process.exit(0)"]);
      try {
        const volume = await anonymousVolume(id);
        if (failure === "prepare")
          await expect(rethrowPreparationFailure(command, id, new Error("fixture"))).rejects.toMatchObject({ code: "ENV_PREPARATION_FAILED" });
        else await recoverDockerAttempts(command, [key], AbortSignal.timeout(30_000));
        await expect(docker(["volume", "inspect", volume])).rejects.toThrow(/no such volume/iu);
        expect(await docker(["volume", "inspect", named, "--format", "{{.Name}}"])).toBe(named);
      } finally { await docker(["rm", "--force", "--volumes", id]).catch(() => {}); }
    }
  } finally { await docker(["volume", "rm", named]); }
}, 90_000);

test.skipIf(!enabled)("non-root task users can connect to the attempt gateway without its control socket", async () => {
  const command: DockerCommand = (args, options) =>
    runDockerCommand(process.env.EVALUATOR_TEST_DOCKER_EXECUTABLE ?? "docker", args, options);
  const gateway = await createModelGateway(command, {
    key: { runId: randomUUID(), unitId: "task", attemptId: randomUUID() },
    phase: "solve", preparedImage: PINNED_NODE_IMAGE, signal: AbortSignal.timeout(60_000),
  });
  try {
    // An HTTP refusal proves that the gateway saw the request. No model or
    // external endpoint is needed, and the client cannot use the network.
    const response = await docker(["run", "--rm", "--pull=never", "--network=none", "--user=1001:1001",
      "--mount", "type=volume,source=" + gateway.volume + ",target=" + GATEWAY_SOCKET_TARGET + ",readonly",
      PINNED_NODE_IMAGE, "node", "-e", [
        "const files = require('node:fs').readdirSync(process.argv[1]);",
        "const socketPath = process.argv[1] + '/gateway.sock';",
        "require('node:http').get({ socketPath, path: '/v1/models' }, res => {",
        "  console.log(JSON.stringify({ status: res.statusCode, files })); res.resume();",
        "});",
      ].join(""), GATEWAY_SOCKET_TARGET]);
    expect(JSON.parse(response)).toEqual({ status: 403, files: ["gateway.sock"] });
  } finally {
    await gateway.dispose(AbortSignal.timeout(60_000));
  }
}, 150_000);
