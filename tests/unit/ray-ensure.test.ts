import { mkdtemp, mkdir, rm, writeFile, symlink, lstat, readFile, access, chmod, link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { deploymentFingerprint, deploymentPlan, prepareJobsToken, stageDeploymentBuildContext, type ServiceState } from "../../scripts/ray-smoke/ensure.mjs";

const digest = `sha256:${"a".repeat(64)}`;
const appServices = ["head", "worker-a", "worker-b", "gateway", "coordinator"];
const dependencies = ["docker-a", "docker-b"];

function clusterStates(imageId: string): Record<string, ServiceState> {
  return Object.fromEntries([...appServices, ...dependencies].map(name => [name, {
    id: name,
    imageId: appServices.includes(name) ? imageId : "docker-image",
    running: true,
    health: ["head", ...dependencies].includes(name) ? "healthy" : null,
  }]));
}

describe("local Ray environment reuse", () => {
  test("a non-root Linux submitter can read the private Jobs token across runs", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "ray-credentials-"));
    try {
      const root = join(workspace, "cluster");
      const token = join(root, "security", "jobs-token");
      expect(await prepareJobsToken(root)).toBe("");
      if (process.platform !== "linux" || !process.getuid?.()) {
        await expect(lstat(token)).rejects.toMatchObject({ code: "ENOENT" });
        return;
      }
      const info = await lstat(token);
      expect(info.uid).toBe(process.getuid());
      expect(info.mode & 0o777).toBe(0o600);
      const value = await readFile(token);
      expect(value.length).toBe(64);
      expect(await prepareJobsToken(root)).toBe("");
      expect(value.equals(await readFile(token))).toBe(true);
    } finally { await rm(workspace, { recursive: true, force: true }); }
  });

  test.skipIf(process.platform !== "linux" || !process.getuid?.())(
    "managed Jobs refuses links and group-readable credentials without changing them", async () => {
      const root = await mkdtemp(join(tmpdir(), "ray-unsafe-credentials-"));
      try {
        const directory = join(root, "security");
        const target = join(root, "other");
        const token = join(directory, "jobs-token");
        await writeFile(target, "unchanged", { mode: 0o600 });
        await mkdir(directory, { mode: 0o700 });
        for (const create of [symlink, link]) {
          await create(target, token);
          await expect(prepareJobsToken(root)).rejects.toThrow("private regular");
          expect(await readFile(target, "utf8")).toBe("unchanged");
          await rm(token);
        }
        await writeFile(token, "existing");
        await chmod(token, 0o640);
        await expect(prepareJobsToken(root)).rejects.toThrow("private regular");
        expect((await lstat(token)).mode & 0o777).toBe(0o640);
      } finally { await rm(root, { recursive: true, force: true }); }
    });

  test("managed Jobs does not reuse a manual cluster that mounts a host resource directory", () => {
    const image = { id: "image-1", fingerprint: "current" };
    const states = clusterStates(image.id);
    for (const name of ["head", "worker-a", "worker-b"]) states[name]!.resourceDirectory = "/manual/resources";
    expect(deploymentPlan(image.fingerprint, image, states).ready).toBe(false);
    expect(deploymentPlan(image.fingerprint, image, states, "/manual/resources").ready).toBe(true);
  });

  test("Docker build staging is self-contained and removes only staging files", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ray-pnpm-context-"));
    const workspace = join(directory, "evaluator"), sdk = join(directory, "linked-sdk");
    try {
      for (const path of ["dist", "scripts", "playbook/network", "tests/fixtures/ray", "node_modules"]) await mkdir(join(workspace, path), { recursive: true });
      await mkdir(join(sdk, "dist"), { recursive: true });
      await writeFile(join(sdk, "package.json"), '{"name":"linked-test-sdk"}');
      await writeFile(join(sdk, "dist/index.js"), "export const sdk = true;\n");
      await writeFile(join(workspace, "dist/index.js"), "export {};\n");
      await writeFile(join(workspace, "playbook/network/official.yaml"), "proxy: {}\n");
      await writeFile(join(workspace, "tests/fixtures/ray/plugin.mjs"), "export {};\n");
      await symlink(sdk, join(workspace, "node_modules/linked-test-sdk"), process.platform === "win32" ? "junction" : "dir");
      const context = await stageDeploymentBuildContext(workspace);
      try {
        expect(await readFile(join(context.directory, "playbook/network/official.yaml"), "utf8")).toBe("proxy: {}\n");
        await expect(lstat(join(context.directory, "node_modules"))).rejects.toMatchObject({code:"ENOENT"});
        expect(await readFile(join(context.directory,"dist/index.js"),"utf8")).toContain("export");
      } finally { await context.dispose(); }
      await expect(access(context.directory)).rejects.toThrow();
      expect(await readFile(join(sdk, "dist/index.js"), "utf8")).toContain("sdk = true");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  test("reuses a healthy cluster with the desired image", () => {
    expect(deploymentPlan("current", { id: "image-1", fingerprint: "current" }, clusterStates("image-1")))
      .toEqual({ build: false, ready: true, forceRecreate: false });
  });

  test("builds when source inputs change and recreates unhealthy containers", () => {
    const states = clusterStates("image-1");
    expect(deploymentPlan("new", { id: "image-1", fingerprint: "old" }, states))
      .toEqual({ build: true, ready: false, forceRecreate: false });
    states.head!.health = "unhealthy";
    expect(deploymentPlan("old", { id: "image-1", fingerprint: "old" }, states))
      .toEqual({ build: false, ready: false, forceRecreate: true });
    delete states["worker-b"];
    expect(deploymentPlan("old", { id: "image-1", fingerprint: "old" }, states).ready).toBe(false);
  });

  test("fingerprints contents rather than file timestamps", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "evaluator-ray-ensure-"));
    try {
      await mkdir(join(workspace, "scripts"), { recursive: true });
      await mkdir(join(workspace, "tests", "fixtures", "ray"), { recursive: true });
      await mkdir(join(workspace, "node_modules", "linked-test-sdk", "dist"), { recursive: true });
      await mkdir(join(workspace, "playbook", "network"), { recursive: true });
      const network = join(workspace, "playbook", "network", "official.yaml");
      await writeFile(network, "proxy: {}\n");
      const script = join(workspace, "scripts", "start.mjs");
      await writeFile(script, "old");
      await writeFile(join(workspace, "tests", "fixtures", "ray", "plugin.mjs"), "fixture");
      await writeFile(join(workspace, "node_modules", "linked-test-sdk", "package.json"), "{}");
      await writeFile(join(workspace, "node_modules", "linked-test-sdk", "dist", "index.mjs"), "export {};");
      const first = await deploymentFingerprint(digest, workspace);
      await writeFile(join(workspace, "node_modules", "linked-test-sdk", "dist", "index.mjs"), "export const unrelated = true;");
      expect(await deploymentFingerprint(digest, workspace)).toBe(first);
      await writeFile(script, "new");
      const second = await deploymentFingerprint(digest, workspace);
      expect(second).not.toBe(first);
      await writeFile(network, "proxy: null\n");
      expect(await deploymentFingerprint(digest, workspace)).not.toBe(second);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});
