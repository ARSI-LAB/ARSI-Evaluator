import { executionAccess } from "../../src/core/validation/environment-access.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { test, expect } from "vitest";

import { DockerEnvironment } from "../../src/plugins/environments/docker/environment.js";
import { buildFileManifest } from "../../src/core/artifacts/artifacts.js";
import { fingerprintConfig } from "../../src/core/results/run-manifest.js";
import {
  JIUWENSWARM_PROCESS_CLI_NAME,
  JIUWENSWARM_MIN_VERSION,
  jiuwenswarmEnvironmentInstallation,
} from "../../src/runtimes/jiuwenswarm/runtime.js";
import { resolveLinuxUvBinary } from "../../src/infrastructure/runtime-installation/uv-binary.js";
import { JiuwenswarmSolver } from "../../src/domains/harness/solvers/jiuwenswarm.js";
import type { CommandSpec, EnvironmentSession } from "../../src/core/contracts/environment.js";
import type { JsonValue } from "../../src/core/contracts/task.js";

const fixtureBundle = join(import.meta.dirname, "..", "fixtures", "harness-resources", "jiuwenswarm");

const dockerEnabled = process.env.EVALUATOR_TEST_DOCKER === "1";
// The image build injects the host uv into a linux/x64 container, so the gate
// is the same resolution the docker installation performs.
const hostUv = await resolveLinuxUvBinary(AbortSignal.timeout(20_000), message => new Error(message))
  .then(() => true)
  .catch(() => false);

async function collect(
  session: EnvironmentSession,
  command: CommandSpec,
  signal: AbortSignal,
): Promise<{ stdout: string; stderr: string; code: number | null; signal: string | null }> {
  const handle = await session.start(command, signal);
  const read = async (stream: AsyncIterable<Uint8Array>): Promise<string> => {
    let text = "";
    for await (const chunk of stream) text += new TextDecoder().decode(chunk);
    return text;
  };
  const [stdout, stderr, exit] = await Promise.all([read(handle.stdout), read(handle.stderr), handle.done]);
  return { stdout, stderr, code: exit.code, signal: exit.signal };
}

test.skipIf(!dockerEnabled || !hostUv)(
  "bakes the jiuwenswarm harness and prepares the bundle with an unprivileged Docker image user",
  async () => {
    const signal = AbortSignal.timeout(1_800_000);
    const root = await mkdtemp(join(tmpdir(), "evaluator-jiuwenswarm-docker-"));
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    try {
      const context = join(root, "task-context");
      await mkdir(context, { recursive: true });
      const dockerfile = join(context, "Dockerfile");
      await writeFile(dockerfile, [
        "FROM debian:bookworm-slim",
        "RUN mkdir /workspace && chown nobody:nogroup /workspace",
        "USER nobody",
        "",
      ].join("\n"));
      const manifest = await buildFileManifest(context, []);
      const sourceHash = fingerprintConfig(manifest.files as unknown as JsonValue);

      const installation = await jiuwenswarmEnvironmentInstallation(true, signal, JIUWENSWARM_MIN_VERSION);
      const environment = new DockerEnvironment({ platform: "linux/amd64" });
      const session = await environment.prepare(
        {
          workdir: "/workspace",
          image: null,
          initialFiles: [],
          build: { context, dockerfile, sourceHash },
          runtime: [
            { name: "node", version: "24.x", platform: "any" },
            { name: "shell", version: "any", platform: "any" },
          ],
          installation,
        },
        { root, execution: agentDir, validation: join(root, "verifier"), products: join(root, "artifacts") },
        executionAccess,
        signal,
      );
      try {
        expect(session.runtime).toMatchObject({
          root: "/opt/evaluator-agent",
          stateRoot: "/opt/evaluator-agent/state",
          persistent: false,
        });
        expect(session.metadata).toMatchObject({ kind: "docker", platform: "linux/amd64" });
        const user = await collect(session, {
          executable: "sh",
          args: ["-c", "test ! -w /opt/evaluator-agent && id -u"],
          cwd: "/workspace",
          env: {},
          input: null,
        }, signal);
        expect({ code: user.code, uid: user.stdout.trim() }).toEqual({ code: 0, uid: "65534" });

        const solver = new JiuwenswarmSolver(fixtureBundle,
          { name: "fake-model", endpoint: "http://127.0.0.1:9/v1", provider: "fake", api: "openai-completions" },
          { value: "fake-key", reference: null },
          undefined,
          { environmentName: "docker", runtime: { version: JIUWENSWARM_MIN_VERSION } },
        );
        const paths = {
          root,
          execution: agentDir,
          validation: join(root, "verifier"),
          products: join(root, "artifacts"),
        };
        const prepared = await solver.prepare(session, {
          key: { runId: "run-it", unitId: "test:0", attemptId: "attempt-1" },
          paths,
          signal,
        });
        try {
          const recorded = JSON.parse(await readFile(join(agentDir, "installation.json"), "utf8"));
          expect(recorded).toMatchObject({
            digest: expect.any(String),
            harnessVersion: JIUWENSWARM_MIN_VERSION,
            runtimeIdentity: session.runtime?.identity,
          });
          expect(recorded.home).toMatch(/^\/opt\/evaluator-agent\/state\/native\/attempt-[0-9]+-[a-f0-9]{24}$/u);

          // The baked venv must really execute the headless CLI in the container.
          const help = await collect(
            session,
            {
              executable: posix.join(session.runtime!.root, "jiuwenswarm/home/bin", JIUWENSWARM_PROCESS_CLI_NAME),
              args: ["--help"],
              cwd: "/workspace",
              env: { HOME: recorded.home, JIUWENSWARM_DATA_DIR: recorded.home },
              input: null,
            },
            signal,
          );
          expect({ code: help.code, signal: help.signal }).toEqual({ code: 0, signal: null });
          expect(`${help.stdout}${help.stderr}`.trim()).not.toBe("");
        } finally {
          await prepared.dispose?.(AbortSignal.timeout(60_000));
          await solver.dispose();
        }
      } finally {
        await session.dispose(AbortSignal.timeout(60_000));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  1_900_000,
);
