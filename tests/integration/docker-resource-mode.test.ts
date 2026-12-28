import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { uploadDockerFile } from "../../src/infrastructure/containers/file-access.js";
import type { DockerCommand } from "../../src/infrastructure/containers/runtime-contract.js";
import { scanTree } from "../../src/runtimes/shared/resource-tree.mjs";

test.skipIf(process.env.EVALUATOR_TEST_DOCKER !== "1")(
  "Docker uploads preserve the DSH resource digest and existing destination permissions",
  async () => {
    const execute = promisify(execFile);
    const docker: DockerCommand = (args, options) =>
      execute("docker", args, { signal: options?.signal, timeout: 30_000, windowsHide: true });
    const root = await mkdtemp(join(tmpdir(), "office-resources-"));
    const signal = AbortSignal.timeout(60_000);
    try {
      await mkdir(join(root, "skills", "verify"), { recursive: true });
      const markdown = join(root, "skills", "verify", "SKILL.md");
      await writeFile(markdown, "Check the result.\n", { mode: 0o644 });
      await writeFile(join(root, "skills", "verify", "check.sh"), "#!/bin/sh\n", { mode: 0o755 });
      const { result } = await scanTree(root, "dsh", ["skills/"]);
      const id = (await docker(["run", "-d", "--rm", "--network", "none", "node:24.22.1-bookworm-slim", "sleep", "90"])).stdout.trim();
      try {
        await docker(["exec", id, "mkdir", "-p", "/opt/evaluator/uploads"]);
        await docker(["cp", resolve("src/runtimes/shared/resource-tree.mjs"), id + ":/scan.mjs"]);
        const owner = { uid: 1000, gid: 1000 };
        await uploadDockerFile(docker, id, root, "/resources", owner, signal);
        const verify = "import { scanTree } from '/scan.mjs'; await scanTree('/resources', 'dsh', ['skills/'], process.argv[1]);";
        await docker(["exec", "--user", "1000:1000", id, "node", "--input-type=module", "-e", verify, result.digest]);
        const target = "/resources/skills/verify/SKILL.md";
        await docker(["exec", id, "chmod", "750", target]);
        await uploadDockerFile(docker, id, markdown, target, owner, signal);
        expect((await docker(["exec", id, "stat", "-c", "%a", target])).stdout.trim()).toBe("750");
        await expect(docker(["exec", id, "node", "--input-type=module", "-e", verify, result.digest]))
          .rejects.toThrow("Resource digest changed");
      } finally {
        await docker(["rm", "-f", id]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 90_000,
);
