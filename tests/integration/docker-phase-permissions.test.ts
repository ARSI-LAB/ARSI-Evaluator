import { executionAccess, privateAccess } from "../../src/core/validation/environment-access.js";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { EnvironmentSession, TransferSpec } from "../../src/core/contracts/environment.js";
import { runDockerCommand } from "../../src/infrastructure/containers/command.js";
import { PINNED_NODE_IMAGE } from "../../src/infrastructure/containers/runtime-contract.js";
import { readProcess } from "../../src/infrastructure/process/output.js";
import { loadGenericHarborTask, parseHarborConfig } from "../../src/domains/harness/benchmarks/protocols/harbor/index.js";
import { DockerEnvironment } from "../../src/plugins/environments/docker/environment.js";
import { HarborShellVerifier } from "../../src/domains/harness/verifiers/shell.js";

const enabled = process.platform === "linux" && process.env.EVALUATOR_TEST_DOCKER === "1";
const image = "evaluator-phase-users:" + randomUUID();
const docker = (args: string[]) => runDockerCommand("docker", args, { signal: AbortSignal.timeout(60_000) });
let fixture: string;

beforeAll(async () => {
  if (!enabled) return;
  fixture = await mkdtemp(join(tmpdir(), "evaluator-phase-users-"));
  await writeFile(join(fixture, "Dockerfile"),
    `FROM ${PINNED_NODE_IMAGE}\nRUN mkdir -p /workspace/private && chmod 0700 /workspace/private && echo secret >/workspace/private/token && chmod 0600 /workspace/private/token\nUSER node\n`);
  await docker(["build", "--tag", image, fixture]);
}, 65_000);

afterAll(async () => {
  if (!fixture) return;
  await docker(["image", "rm", image]).catch(() => {});
  await rm(fixture, { recursive: true, force: true });
});

const combinations = [["root", "root"], ["root", "nobody"], ["node", "root"], ["node", "nobody"]] as const;
test.skipIf(!enabled).each(combinations)("solve user %s and grading user %s use the declared permissions", async (solve, verify) => {
  const root = await mkdtemp(join(fixture, "task-"));
  const paths = (phase: string) => {
    const dir = join(root, phase);
    return { root: dir, execution: join(dir, "agent"), validation: join(dir, "verifier"), products: join(dir, "artifacts") };
  };
  const signal = AbortSignal.timeout(140_000);
  const environment = new DockerEnvironment();
  const verifier = new HarborShellVerifier();
  const toml = `artifacts = ["/workspace/answer"]\n[environment]\ndocker_image = "${image}"\nworkdir = "/workspace"\n[agent]\nuser = "${solve}"\n[verifier]\nuser = "${verify}"\n`;
  await writeFile(join(root, "task.toml"), toml);
  await writeFile(join(root, "instruction.md"), "Write the answer into the workspace.\n");
  await mkdir(join(root, "tests"), { mode: 0o700 });
  await writeFile(join(root, "tests", "test.sh"),
    `set -eu\ntest "$(id -un)" = ${verify}\ntest "$(stat -c '%u:%a' /workspace/private)" = 0:700\ntest "$(stat -c '%u:%a' /tests/test.sh)" = "$(id -u):700"\ntest "$(stat -c '%u:%a' /tests/private-data)" = "$(id -u):600"\nprintf '1\n' > /logs/verifier/reward.txt\n`,
    { mode: 0o600 });
  await writeFile(join(root, "tests", "private-data"), "fixture", { mode: 0o600 });
  const input = join(root, "input");
  await writeFile(input, "private input", { mode: 0o600 });
  const task = await loadGenericHarborTask(root, root, "example", parseHarborConfig({
    source: { kind: "local", path: root }, defaults: { agentUser: "nobody", verifierUser: "node" },
  }), verifier, signal);
  const run = async (session: EnvironmentSession, source: string) =>
    readProcess(await session.start({ executable: "node", args: ["-e", source], cwd: session.workdir, env: {}, input: null }, signal), signal);
  const spec: TransferSpec = { kind: "artifacts", workdir: "/workspace", paths: ["/workspace/answer"] };
  const oldUmask = process.umask(0o077);
  let shared: EnvironmentSession | undefined;
  let separate: EnvironmentSession | undefined;
  try {
    shared = await environment.prepare({
      ...task.solveEnv, network: "none", initialFiles: [{ source: input, target: "initial" }],
    }, paths("shared"), executionAccess, signal);
    await shared.upload(input, "uploaded", signal);
    const solved = await run(shared, `const f=require('node:fs');const a=require('node:assert/strict');
      a.equal(process.getuid(), ${solve === "root" ? 0 : 1000});
      a.equal(f.statSync('.').mode & 0o7777, 0o1777);
      a.equal(f.statSync('private').uid, 0); a.equal(f.statSync('private').mode & 0o777, 0o700);
      a.equal(f.existsSync('/tests/test.sh'), false);
      for(const p of ['initial','uploaded']){ a.equal(f.readFileSync(p,'utf8'),'private input'); a.equal(f.statSync(p).uid,process.getuid()); }
      f.writeFileSync('answer','42',{mode:0o600}); f.writeFileSync('/logs/agent/live','event',{mode:0o600});`);
    expect(solved.code, solved.stderr).toBe(0);
    await shared.download("/logs/agent/live", join(root, "live"), signal);
    expect(await readFile(join(root, "live"), "utf8")).toBe("event");
    const exported = await shared.exportState(spec, join(root, "state.tar"), signal);
    await shared.enterPrivateAccess?.("none", signal);
    const checked = await run(shared, `const f=require('node:fs');const a=require('node:assert/strict');
      a.equal(f.statSync('answer').mode & 0o777, 0o600);
      if (${verify === "root"}) a.equal(f.readFileSync('answer','utf8'),'42');
      else a.throws(() => f.readFileSync('answer'), {code:'EACCES'});
      f.writeFileSync('graded','ok',{mode:0o600});`);
    expect(checked.code, checked.stderr).toBe(0);
    expect((await verifier.verify(task.verification, shared, signal)).rewards).toEqual({ reward: 1 });
    await shared.dispose(signal);
    shared = undefined;
    expect((await stat(join(paths("shared").execution, "live"))).uid).toBe(process.getuid?.());
    expect((await stat(join(paths("shared").validation, "reward.txt"))).uid).toBe(process.getuid?.());

    separate = await environment.prepare({
      ...task.solveEnv, sharedLogs: false, network: "none", executionUsers: { private: verify },
    }, paths("separate"), privateAccess, signal);
    await separate.restoreState(exported, signal);
    const restored = await run(separate, `const f=require('node:fs');const a=require('node:assert/strict');
      a.equal(f.readFileSync('answer','utf8'),'42');a.equal(f.statSync('answer').uid,process.getuid());
      a.equal(f.statSync('answer').mode & 0o777,0o600);a.equal(f.statSync('private').uid,0);`);
    expect(restored.code, restored.stderr).toBe(0);
    expect((await verifier.verify(task.verification, separate, signal)).rewards).toEqual({ reward: 1 });
    expect(await readFile(join(root, "task.toml"), "utf8")).toBe(toml);
  } finally {
    process.umask(oldUmask);
    await Promise.all([shared?.dispose(AbortSignal.timeout(30_000)), separate?.dispose(AbortSignal.timeout(30_000))]);
    await chmod(root, 0o700);
  }
}, 180_000);
