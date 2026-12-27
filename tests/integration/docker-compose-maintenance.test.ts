import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { dockerAttemptLabels } from "../../src/infrastructure/containers/attempt-labels.js";
import { runDockerCommand } from "../../src/infrastructure/containers/command.js";
import { DockerComposeProject } from "../../src/infrastructure/containers/compose.js";
import { captureDockerLogOwnership, restoreStoppedLogOwnership } from "../../src/infrastructure/containers/log-ownership.js";
import { EVALUATOR_NODE_EXECUTABLE, PINNED_NODE_IMAGE, type DockerCommand } from "../../src/infrastructure/containers/runtime-contract.js";
import { DockerSession } from "../../src/plugins/environments/docker/session.js";

test.skipIf(process.env.EVALUATOR_COMPOSE_DOCKER_TESTS !== "1")(
  "a Compose network owner can exit before collection without losing mounted agent evidence", async () => {
    const executable = process.env.EVALUATOR_TEST_DOCKER_EXECUTABLE ?? "docker";
    const root = await mkdtemp(join(process.env.EVALUATOR_COMPOSE_TEST_TMP ?? tmpdir(), "compose-exit-"));
    const paths = { root, execution: join(root, "agent"), validation: join(root, "verifier"), products: join(root, "artifacts") };
    const signal = AbortSignal.timeout(90_000);
    const key = { runId: randomUUID(), unitId: "network", attemptId: "one" };
    const labels = dockerAttemptLabels(key, "solve");
    const image = PINNED_NODE_IMAGE;
    const platform = "linux/amd64";
    const calls: string[][] = [];
    const command: DockerCommand = async (args, options) => {
      calls.push(args);
      return runDockerCommand(executable, args, options);
    };
    const service = "warehouse-api";
    const idle = ["-e", "setInterval(() => {}, 60000)"];
    const project = new DockerComposeProject(command, executable, {
      image, workdir: "/tmp", initialFiles: [], runtime: [], services: {
        main: { image, properties: { network_mode: "service:" + service } },
        [service]: { image, properties: { command: ["node", ...idle] } },
      },
    }, paths, key, "solve");
    const mounts = [{ source: paths.execution, target: "/logs/agent" }];
    let session: DockerSession | undefined;
    let created = false;
    try {
      await mkdir(paths.execution);
      const id = await project.create({
        image, platform, labels, entrypoint: [EVALUATOR_NODE_EXECUTABLE], command: idle,
        volumes: mounts.map(mount => ({ type: "bind", ...mount })),
      }, { [service]: image }, labels, signal);
      created = true;
      const owners = await captureDockerLogOwnership(command, id, ["/logs/agent"], signal);
      const identity = { reference: image, id: image };
      session = new DockerSession(id, "/tmp", "/logs/agent", "/logs/verifier", executable, command, {
        containerId: id, executionOwner: { uid: 0, gid: 0 }, kind: "docker", materials: "public", platform,
        platformResolution: { platform, source: "native", nativePlatform: platform, execution: "native" },
        baseImage: identity, derivedImage: identity, runtimes: [], resources: {
          requested: { cpus: null, memory: null, storage: null }, effective: { cpus: null, memoryBytes: null, storage: { enforced: false } },
        },
      }, owners, async () => {}, undefined, project, "/tmp", active => restoreStoppedLogOwnership(command, {
        image, platform, labels, owners, mounts,
      }, active));
      await command(["exec", id, "node", "-e", "require('fs').writeFileSync('/logs/agent/trace','from-main',{mode:0o600})"], { signal });
      const owner = project.identities[service];
      if (!owner) throw new Error("Missing test service");
      await command(["stop", "--time", "0", owner], { signal });
      await expect(session.quiesce(signal)).rejects.toMatchObject({ code: "ENV_CONTAINER_EXITED", containerId: owner });
      await session.dispose(AbortSignal.timeout(60_000));
      expect(calls.some(args => args[0] === "start")).toBe(false);
      expect(await readFile(join(paths.execution, "trace"), "utf8")).toBe("from-main");
      expect(JSON.parse(await readFile(join(root, "compose-solve-network-exit.json"), "utf8")))
        .toMatchObject({ service, id: owner, status: "exited", oomKilled: false });
    } finally {
      try {
        if (session) await session.dispose(AbortSignal.timeout(60_000));
        else if (created) await project.dispose(AbortSignal.timeout(60_000));
      } finally { await rm(root, { recursive: true, force: true }); }
    }
  }, 180_000,
);
