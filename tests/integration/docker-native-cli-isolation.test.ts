import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { ServiceBinding } from "../../src/core/contracts/plugin.js";
import { executionAccess } from "../../src/core/validation/environment-access.js";
import { ClaudeCodeSolver } from "../../src/domains/harness/solvers/claudecode.js";
import { CodeBuddySolver } from "../../src/domains/harness/solvers/codebuddy.js";
import { CodexSolver } from "../../src/domains/harness/solvers/codex.js";
import { NativeCodeSolver } from "../../src/domains/harness/solvers/native-code.js";
import type { SkillSnapshot } from "../../src/domains/harness/solvers/resources.js";
import { TraeSolver } from "../../src/domains/harness/solvers/trae.js";
import { ZCodeSolver } from "../../src/domains/harness/solvers/zcode.js";
import { runDockerCommand } from "../../src/infrastructure/containers/command.js";
import { DockerRuntime } from "../../src/infrastructure/containers/runtime.js";
import { DOCKER_PLATFORM, PINNED_NODE_IMAGE } from "../../src/infrastructure/containers/runtime-contract.js";
import { DockerEnvironment } from "../../src/plugins/environments/docker/environment.js";

const names = ["codex", "claudecode", "qwencode", "kimicode", "minimaxcode", "opencode", "codebuddy", "trae", "zcode"] as const;
type Name = typeof names[number];

function solver(name: Name, revision: string) {
  const api = name === "codex" ? "openai-responses" : name === "claudecode" ? "anthropic-messages" : "openai-completions";
  const binding: ServiceBinding = {
    model: { name: "test-model", provider: null, endpoint: "http://127.0.0.1:1", api },
    auth: { value: "offline-test-stub", reference: null },
  };
  const policy = { mcp: "disabled" } as const;
  const resources: SkillSnapshot = {
    digest: revision, skills: [{ name: "check", text: revision, files: [{
      path: "scripts/revision", executable: true, data: Buffer.from("#!/bin/sh\nprintf " + revision + "\n").toString("base64"),
    }] }],
  };
  switch (name) {
    case "codex": return new CodexSolver(binding, policy, undefined, resources);
    case "claudecode": return new ClaudeCodeSolver(binding, policy, undefined, resources);
    case "codebuddy": return new CodeBuddySolver(binding, policy, undefined, resources);
    case "trae": return new TraeSolver(binding, policy, undefined, resources);
    case "zcode": return new ZCodeSolver(binding, policy, undefined, resources);
    default: return new NativeCodeSolver(name, binding, policy, undefined, resources);
  }
}

test.skipIf(process.env.EVALUATOR_TEST_DOCKER !== "1").each(names)(
  "%s launches isolated revisions from the same Docker image",
  async name => {
    const directory = await mkdtemp(join(tmpdir(), "evaluator-native-cli-"));
    vi.stubEnv("EVALUATOR_CACHE_DIR", join(directory, "cache"));
    const dockerExecutable = process.env.EVALUATOR_TEST_DOCKER_EXECUTABLE ?? "docker";
    const builder = new DockerRuntime((args, options) => runDockerCommand(dockerExecutable, args, options),
      PINNED_NODE_IMAGE, DOCKER_PLATFORM, undefined, dockerExecutable);
    const signal = AbortSignal.timeout(180_000);
    const docker = async (args: string[]) => (await runDockerCommand(dockerExecutable, args, { signal })).stdout.trim();
    const runId = randomUUID();
    const images = new Set<string>();
    const attempts = [];
    try {
      const selected = join(directory, "selected-cli.json");
      await writeFile(selected, JSON.stringify({ entry: "probe.mjs", args: [name] }));
      for (const revision of ["first", "second"]) {
        const adapter = solver(name, revision);
        const installation = await adapter.runtimeInstallation(signal);
        if (!installation.launcherFiles) throw Error("Missing production launcher for " + name);
        // Keep the production launcher inventory. Replace vendor downloads with
        // the selected CLI probe. Only the OpenCode launcher checks for rg.
        const runtime = await builder.prepare(PINNED_NODE_IMAGE, adapter.requirements(), signal, undefined, undefined, {
          id: installation.id + ":" + runId,
          files: [...installation.launcherFiles,
            { source: selected, target: "selected-cli.json" },
            { source: join(import.meta.dirname, "../fixtures/harness-resources/native-cli/probe.mjs"), target: "probe.mjs" }],
          commands: name === "opencode" ? [{ executable: "node", args: ["-e", [
            "const fs = require('node:fs'), dir = 'plugin-sdk/node_modules/@vscode/ripgrep-linux-' + process.arch + '/bin';",
            "fs.mkdirSync(dir, { recursive: true }); fs.symlinkSync('/usr/bin/false', dir + '/rg');",
          ].join("")] }] : [],
          probes: [],
        });
        images.add(runtime.image);
        if (!runtime.installation) throw new Error("Missing installed launcher for " + name);
        const launchImage = await docker(["image", "inspect", runtime.image, "--format", "{{.Id}}"]);
        const prepared = {
          kind: "docker", platform: DOCKER_PLATFORM, launchImage, gatewayImage: null, gatewayDigest: null, serviceImages: {},
          baseImage: { reference: PINNED_NODE_IMAGE, pinnedReference: PINNED_NODE_IMAGE, id: runtime.baseDigest },
          runtime, solverImage: { image: runtime.image, digest: runtime.digest, runtime: runtime.installation },
        };
        const root = join(directory, revision);
        const paths = { root, execution: join(root, "agent"), validation: join(root, "verifier"), products: join(root, "artifacts") };
        const key = { runId, unitId: name, attemptId: revision };
        await mkdir(root);
        await writeFile(join(root, "allocation.json"), JSON.stringify({ key }));
        const tmpfs = revision === "second";
        const environment = new DockerEnvironment({ dockerExecutable,
          ...(tmpfs && { runtimeState: { storage: "tmpfs", size: "16MiB" } }) });
        const session = await environment.prepare({
          image: PINNED_NODE_IMAGE, prepared, runtime: adapter.requirements(), network: "none", workdir: "/workspace", initialFiles: [],
        }, paths, executionAccess, signal);
        try {
          const [id, image] = (await docker(["inspect", "--format", "{{.Id}} {{.Image}}", session.id])).split(" ");
          const result = await adapter.solve({ id: name, prompt: "Check the current Skill." }, session, { key, paths, signal });
          const observed = JSON.parse(result.finalText);
          expect(observed).toMatchObject({ name, revision, tmpfs, scratchOnDisk: true });
          attempts.push({ id, image, home: observed.home });
        } catch (cause) {
          const stderr = await readFile(join(paths.execution, "stderr.log"), "utf8").catch(() => "");
          throw new Error(name + " " + revision + " failed: " + stderr.slice(-1600), { cause });
        } finally {
          await session.dispose(AbortSignal.timeout(45_000));
        }
      }
      expect(images.size).toBe(1);
      expect(new Set(attempts.map(attempt => attempt.image)).size).toBe(1);
      expect(new Set(attempts.map(attempt => attempt.id)).size).toBe(2);
      expect(new Set(attempts.map(attempt => attempt.home)).size).toBe(2);
    } finally {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
      if (images.size) await runDockerCommand(dockerExecutable,
        ["image", "rm", "--no-prune", ...images], { signal: AbortSignal.timeout(45_000) });
    }
  },
  250_000,
);
