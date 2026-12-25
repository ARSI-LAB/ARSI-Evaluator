import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extract } from "tar";
import { expect, test } from "vitest";
import type { TransferSpec } from "../../src/core/contracts/environment.js";
import { executionAccess } from "../../src/core/validation/environment-access.js";
import { runDockerCommand } from "../../src/infrastructure/containers/command.js";
import { DockerEnvironment } from "../../src/plugins/environments/docker/environment.js";
import { DockerSession } from "../../src/plugins/environments/docker/session.js";

const enabled = process.env.EVALUATOR_COMPOSE_DOCKER_TESTS === "1";
const image = process.env.EVALUATOR_COMPOSE_TEST_IMAGE ?? "node:24.22.1-bookworm-slim";
const docker = process.env.EVALUATOR_TEST_DOCKER_EXECUTABLE ?? "docker";

test.skipIf(!enabled)("Compose exports only the declared service's outputs and propagates container failures", async () => {
  const root = await mkdtemp(join(process.env.EVALUATOR_COMPOSE_TEST_TMP ?? tmpdir(), "compose-artifacts-"));
  const paths = { root, execution: join(root, "agent"), validation: join(root, "verifier"), products: join(root, "artifacts") };
  const signal = AbortSignal.timeout(180_000);
  const idle = ["node", "-e", "setInterval(()=>{},60000)"];
  const file = "/tmp/answer file";
  const folder = "/tmp/missing-dir";
  const present = "/tmp/result";
  const missing = [file, folder, "/tmp/missing-main"];
  const services = { [file]: "api", [folder]: "api", [present]: "worker" };
  const spec: TransferSpec = { kind: "artifacts", workdir: "/app", paths: [...missing, present],
    optionalPaths: missing, services };
  const environment = new DockerEnvironment({ dockerExecutable: docker });
  try {
    const session = await environment.prepare({
      image, workdir: "/app", network: "bridge", initialFiles: [], runtime: [],
      services: {
        main: { image: null, properties: { entrypoint: idle } },
        api: { image, properties: { command: idle } },
        worker: { image, properties: { command: idle } },
      },
    }, paths, executionAccess, signal);
    try {
      if (!(session instanceof DockerSession)) throw new Error("Expected Docker session");
      const containers = session.metadata.services?.containers;
      if (!containers?.api || !containers.worker) throw new Error("Missing test containers");
      const exec = (id: string, script: string) => runDockerCommand(docker, ["exec", id, "node", "-e", script], { signal });
      await exec(session.id, "const fs=require('fs');fs.writeFileSync('/tmp/answer file','decoy');fs.mkdirSync('/tmp/missing-dir')");
      await exec(containers.worker, "require('fs').writeFileSync('/tmp/result','worker answer')");
      await session.quiesce(signal);

      const snapshot = await session.exportState(spec, join(root, "mixed.tar"), signal);
      expect(snapshot.spec).toEqual(spec);
      expect(snapshot.warnings).toHaveLength(3);
      const mixed = join(root, "mixed");
      await mkdir(mixed);
      await extract({ file: snapshot.path, cwd: mixed });
      const manifest = JSON.parse(await readFile(join(mixed, "manifest.json"), "utf8"));
      expect(manifest.present).toEqual([false, false, false, true]);
      expect(manifest.entries.map((entry: { path: string }) => entry.path)).toEqual(["payload/3"]);
      expect(await readFile(join(mixed, "payload/3"), "utf8")).toBe("worker answer");
      expect((await exec(session.id, "process.stdout.write(require('fs').readFileSync('/tmp/answer file'))")).stdout).toBe("decoy");

      const absent = { ...spec, paths: [file], optionalPaths: [file], services: { [file]: "api" } };
      const empty = await session.exportState(absent, join(root, "empty.tar"), signal);
      expect(empty.warnings).toEqual([{ code: "ARTIFACT_COLLECTION_INCOMPLETE", message: expect.stringContaining("service=api") }]);
      await expect(session.exportState({ ...absent, optionalPaths: [] }, join(root, "required.tar"), signal))
        .rejects.toMatchObject({ code: "TRANSFER_FAILED" });

      // Remove only the API container allocated by this test. A missing service
      // is an infrastructure failure even when every output is optional.
      await runDockerCommand(docker, ["rm", "--force", containers.api], { signal });
      await expect(session.exportState(absent, join(root, "fault.tar"), signal)).rejects.toThrow(/No such container/i);
    } finally { await session.dispose(AbortSignal.timeout(30_000)); }
  } finally { await rm(root, { recursive: true, force: true }); }
}, 240_000);
