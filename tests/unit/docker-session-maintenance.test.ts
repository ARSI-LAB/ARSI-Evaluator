import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { DockerComposeProject } from "../../src/infrastructure/containers/compose.js";
import { restoreStoppedLogOwnership } from "../../src/infrastructure/containers/log-ownership.js";
import type { DockerCommand } from "../../src/infrastructure/containers/runtime-contract.js";
import { DockerSession } from "../../src/plugins/environments/docker/session.js";

const roots: string[] = [];
const main = "a".repeat(64);
const service = "b".repeat(64);
const signal = () => AbortSignal.timeout(5000);
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function setup(options: { exit?: boolean; race?: boolean; oom?: boolean; failLogs?: boolean; failDown?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "docker-maintenance-"));
  roots.push(root);
  const calls: string[][] = [];
  let stopped = options.exit;
  const command: DockerCommand = async (args, request) => {
    request?.signal?.throwIfAborted();
    calls.push(args);
    let stdout = "";
    if (args.includes("ps")) stdout = args.at(-1) === "main" ? main : service;
    if (args[0] === "container" && args[1] === "inspect") {
      expect(args[2]).toBe(service);
      stdout = JSON.stringify(stopped ? { Running: false, Status: "exited", ExitCode: 137, OOMKilled: !!options.oom,
        FinishedAt: "2026-01-02T03:04:05.000Z", Health: { Log: ["do-not-publish"] } } : { Running: true });
    }
    if (args[0] === "start" && options.race) {
      stopped = true;
      throw new Error("cannot join network namespace");
    }
    if (args.includes("logs") && options.failLogs) throw new Error("log reader timed out");
    if (args.includes("logs")) stdout = "service failed with API_KEY=xyz-fixture";
    if (args[0] === "inspect") stdout = args.includes("{{.State.Running}}") ? "true" : JSON.stringify({ Running: false });
    if (args.includes("down") && options.failDown) throw new Error("daemon unavailable");
    return { stdout, stderr: "" };
  };
  const paths = { root, execution: join(root, "agent"), validation: join(root, "verifier"), products: join(root, "artifacts") };
  const project = new DockerComposeProject(command, "docker", {
    image: "main", workdir: "/app", initialFiles: [], runtime: [], services: {
      main: { image: "main", properties: { network_mode: "service:api" } },
      api: { image: "side", properties: {} },
    },
  }, paths, { runId: "run", unitId: "task", attemptId: "one" }, "solve");
  await project.create({ image: "main", entrypoint: ["node"], command: ["idle.mjs"] }, { api: "side" }, {}, signal());
  const platform = "linux/amd64";
  const owners = [{ path: "/logs/agent", uid: 25, gid: 26, mode: 0o700 }];
  const image = { reference: "main", id: main };
  const release = vi.fn(async () => {});
  const session = new DockerSession(main, "/app", "/logs/agent", "/logs/verifier", "docker", command, {
    containerId: main, executionOwner: { uid: 0, gid: 0 }, kind: "docker", materials: "public", platform,
    platformResolution: { platform, source: "native", nativePlatform: platform, execution: "native" },
    baseImage: image, derivedImage: image, runtimes: [], resources: {
      requested: { cpus: null, memory: null, storage: null }, effective: { cpus: null, memoryBytes: null, storage: { enforced: false } },
    },
  }, owners, release, undefined, project, "/app", active => restoreStoppedLogOwnership(command, {
    image: "trusted-node", platform, labels: { attempt: "one" }, owners,
    mounts: [{ source: paths.execution, target: "/logs/agent" }],
  }, active));
  return { session, calls, release, root };
}

test.each([{ exit: true }, { exit: true, oom: true }, { race: true }])(
  "preserves mounted logs after an early network owner exit %j", async options => {
    const { session, calls, release, root } = await setup(options);
    const failure = { code: options.oom ? "ENV_CONTAINER_OOM" : "ENV_CONTAINER_EXITED", containerId: service };
    await expect(session.quiesce(signal())).rejects.toMatchObject(failure);
    await expect(session.quiesce(signal())).rejects.toMatchObject(failure);
    const receipt = JSON.parse(await readFile(join(root, "compose-solve-network-exit.json"), "utf8"));
    expect(receipt).toEqual({ service: "api", id: service, status: "exited", exitCode: 137,
      oomKilled: !!options.oom, finishedAt: "2026-01-02T03:04:05.000Z" });
    await Promise.all([session.dispose(signal()), session.dispose(signal())]);
    expect(release).toHaveBeenCalledOnce();
    const logs = await readFile(join(root, "compose-solve.log"), "utf8");
    expect(logs).toContain("service failed");
    expect(logs).not.toContain("xyz-fixture");
    expect(calls.filter(args => args[0] === "stop")).toHaveLength(1);
    expect(calls.filter(args => args[0] === "start")).toHaveLength(options.race ? 1 : 0);
    const helper = calls.filter(args => args[0] === "run");
    expect(helper).toHaveLength(1);
    expect(helper[0]).toEqual(expect.arrayContaining(["--rm", "--read-only", "--network", "none", "--pull", "never", "trusted-node",
      "type=bind,source=" + join(root, "agent") + ",target=/logs/agent"]));
    expect(calls.filter(args => args.includes("down"))).toHaveLength(1);
  },
);

test("quiesce and disposal share a single stop, idle restart and ownership restoration", async () => {
  const { session, calls, root } = await setup({ failLogs: true });
  await session.quiesce(signal());
  await session.quiesce(signal());
  await session.dispose(signal());
  expect(calls.filter(args => args[0] === "stop")).toHaveLength(1);
  expect(calls.filter(args => args[0] === "start")).toEqual([["start", main]]);
  expect(calls.filter(args => args[0] === "exec")).toHaveLength(1);
  expect(calls.at(-1)).toContain("down");
  expect(await readFile(join(root, "compose-solve.log"), "utf8")).toContain("unavailable");
});

test("a cancelled quiesce does not skip cleanup with its own budget", async () => {
  const { session, calls } = await setup({ exit: true });
  await expect(session.quiesce(AbortSignal.abort(new Error("cancelled")))).rejects.toThrow("cancelled");
  await session.dispose(signal());
  expect(calls.filter(args => args[0] === "start")).toHaveLength(0);
  expect(calls.filter(args => args[0] === "run")).toHaveLength(1);
  expect(calls.at(-1)).toContain("down");
});

test("a stopped network owner blocks hooks and snapshots without replacing the environment", async () => {
  const { session, calls, root } = await setup({ exit: true });
  const failure = { code: "ENV_CONTAINER_EXITED", containerId: service };
  await expect(session.enterPrivateAccess(undefined, signal())).rejects.toMatchObject(failure);
  await expect(session.download("/logs/agent", join(root, "copy"), signal())).rejects.toMatchObject(failure);
  await expect(session.exportState({ kind: "artifacts", workdir: "/app", paths: ["/app"] }, join(root, "snapshot"), signal()))
    .rejects.toMatchObject(failure);
  await session.dispose(signal());
  expect(calls.some(args => ["start", "cp", "exec"].includes(args[0] ?? ""))).toBe(false);
  expect(calls.filter(args => args[0] === "run")).toHaveLength(1);
});

test("an unconfirmed Compose down is still a cleanup failure", async () => {
  const { session, release } = await setup({ exit: true, failDown: true });
  await expect(session.dispose(signal())).rejects.toMatchObject({ code: "CLEANUP_FAILED" });
  expect(release).toHaveBeenCalledOnce();
});
