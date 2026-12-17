import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { runCli } from "../../src/cli/main.js";
import { loadConfig } from "../../src/application/config.js";
import { projectRemoteJob, validateRemoteJob } from "../../src/infrastructure/ray/protocol.js";
import { storeRun } from "../fixtures/results/store-fixture.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function fixture(protocol?: string, transform?: (plugin: string) => string) {
  const root = await mkdtemp(join(tmpdir(), "memory-eval-"));
  roots.push(root);
  await cp(join(import.meta.dirname, "../fixtures/memory"), root, { recursive: true });
  const file = join(root, "experiment.yaml");
  const plugin = join(root, "plugin.mjs");
  if (transform) await writeFile(plugin, transform(await readFile(plugin, "utf8")));
  if (protocol) await writeFile(file, "protocol: " + protocol + "\n" + await readFile(file, "utf8"));
  const args = ["run", file, "--patch", join(root, "patch.yaml")];
  const errors: string[] = [];
  const out: string[] = [];
  const io = { out: (msg: string) => { out.push(msg); }, error: (msg: string) => { errors.push(msg); } };
  const run = (...flags: string[]) => runCli([...args, ...flags], io);
  return { root, errors, out, run, io, file };
}

test.each([undefined, "memory-once"])("external protocol %s owns task shape, evidence, offline report and recovery", async protocol => {
  const { root, run, io, errors } = await fixture(protocol);
  expect(await run("--dry-run"), errors.join("\n")).toBe(0);
  expect(await run(), errors.join("\n")).toBe(0);
  const directory = join(root, "results", (await readdir(join(root, "results")))[0]!);
  const parent = join(directory, "memories", "session-1", "attempts");
  const [id] = await readdir(parent);
  if (!id) throw new Error("No saved attempt");
  const result = JSON.parse(await readFile(join(parent, id, "result.json"), "utf8"));
  expect(result).toMatchObject({ schemaVersion: 4, executionStatus: "completed", cleanupStatus: "cleaned",
    assessment: { status: "valid", passed: true }, result: { schema: "memory.recall", version: 1, payload: { recalled: true } } });
  expect(result).not.toHaveProperty("solve");
  expect(result).not.toHaveProperty("verdict");
  expect(result.stages).toMatchObject([{ name: "write", sequence: 1 }, { name: "retrieve", sequence: 2 }, { name: "evaluate", sequence: 3 }]);
  const read = async (path: string) => JSON.parse(await readFile(join(directory, path), "utf8"));
  expect(await read("results.jsonl")).toMatchObject({ unitId: "conversation/1", attemptId: id, attemptCount: 1 });
  expect(await read("points/recall/metrics/quality/recall.json")).toMatchObject({ unitId: "conversation/1", data: { value: 1 } });
  expect((await read("memories/session-1/attempts/" + id + "/files.json")).files).toContainEqual(
    expect.objectContaining({ kind: "query-response", path: "observations/answer.json", required: true }));
  expect(await readFile(join(parent, id, "observations/answer.json"), "utf8")).toContain("Shanghai");
  expect(JSON.parse(await readFile(join(directory, "config.yaml"), "utf8"))).not.toHaveProperty("solver");
  await rm(join(directory, "report.md"));
  expect(await runCli(["report", directory], io), errors.join("\n")).toBe(0);
  expect(await readFile(join(directory, "report.md"), "utf8")).toContain("# Memory Evaluation");
  const unitReport = await readFile(join(directory, "points/recall/report.md"), "utf8");
  expect(unitReport).toContain("## Memory recall\n\n1");
  expect(unitReport).toContain("## Memory Service");
  if (protocol) {
    expect(await run("--resume")).not.toBe(0);
    expect(errors.join("\n")).toContain("single-run");
  } else {
    expect(await run("--resume"), errors.join("\n")).toBe(0);
    for (const history of ["initial", "resume-1"]) {
      expect(await read("reports/" + history + "/results.jsonl")).toEqual(await read("results.jsonl"));
      expect(await read("reports/" + history + "/points/recall/metrics/index.json")).toMatchObject({ unitId: "conversation/1" });
    }
  }
  expect(await readdir(parent)).toEqual([id]);
}, 30000);

test.each([false, true])("only a selected optional runtime is bound and sent to Ray (selected=%s)", async selected => {
  const { root, run, file, errors } = await fixture(undefined, code => {
    const plugin = code.replace("components: { backend:", "components: { helper: { contract: memory, required: false, runtime: true }, backend:")
      .replace("async listen(signal)", "requirements: () => [], async listen(signal)");
    return selected ? plugin.replace("return { components: { backend:", 'return { components: { helper: { name: "loopback", config: { prefix: "test" } }, backend:') : plugin;
  });
  expect(await run("--dry-run"), errors.join("\n")).toBe(0);
  expect(await run(), errors.join("\n")).toBe(0);
  const { experiment } = await loadConfig(file, {}, {}, { patchPath: join(root, "patch.yaml") });
  expect(experiment.runtimeSlot).toBe(selected ? "helper" : undefined);
  const remote = projectRemoteJob({
    config: experiment, run: { ...storeRun, protocol: { ...storeRun.protocol, name: experiment.protocol } },
    job: { runId: storeRun.runId, configFingerprint: storeRun.configFingerprint, attemptId: "attempt",
      unitId: "conversation/1", unit: { id: "conversation/1", directory: "session-1", dimensions: null }, ref: { id: "conversation/1", recordKey: 1 } },
    packageDigest: "sha256:" + "a".repeat(64), uploadEndpoint: "https://collector.invalid", previousAttempts: [],
  });
  expect(remote.safeConfig.runtimeSlot).toBe(experiment.runtimeSlot);
  expect(Object.hasOwn(remote.safeConfig.components, "helper")).toBe(selected);
  expect(() => validateRemoteJob({ ...remote, safeConfig: { ...remote.safeConfig, runtimeSlot: "unknown" } })).toThrow();
});

test("unsupported protocol override fails before execution", async () => {
  const { run, errors } = await fixture("operator");
  expect(await run("--dry-run")).not.toBe(0);
  expect(errors.join("\n")).toContain("requires protocol: memory");
});

test.each(["../escape", "CON", "result.json", "/absolute", "C:/absolute"])("unsafe evidence path %s is rejected", async path => {
  const { run, errors } = await fixture(undefined, code => code.replace("observations/answer.json", path));
  expect(await run()).not.toBe(0);
  expect(errors.join("\n")).toMatch(/evidence|unsafe/i);
});

test("unsafe domain layout fails before resource creation", async () => {
  const { run, errors } = await fixture(undefined, code => code.replace('root: "memories"', 'root: "../escape"'));
  expect(await run("--dry-run")).not.toBe(0);
  expect(errors.join("\n")).toMatch(/unsafe evidence root/i);
});

test.each(["batch", "pipeline"])("custom configuration and components support %s preparation", async mode => {
  const { root, run, file, errors } = await fixture();
  await writeFile(file, await readFile(file, "utf8") + "\nrun:\n  preparation:\n    mode: " + mode + "\n");
  expect(await run(), errors.join("\n")).toBe(0);
  const directory = join(root, "results", (await readdir(join(root, "results")))[0]!);
  expect(JSON.parse(await readFile(join(directory, "config.yaml"), "utf8"))).toMatchObject({
    protocol: "memory", components: { backend: { name: "loopback", config: { prefix: "cities" } } },
  });
});

test("the registered decoder rejects corrupted evidence before offline aggregation", async () => {
  const { root, run, io, errors } = await fixture();
  expect(await run(), errors.join("\n")).toBe(0);
  const directory = join(root, "results", (await readdir(join(root, "results")))[0]!);
  const attempts = join(directory, "memories", "session-1", "attempts");
  const file = join(attempts, (await readdir(attempts))[0]!, "result.json");
  const record = JSON.parse(await readFile(file, "utf8"));
  record.result.payload.recalled = "false";
  await writeFile(file, JSON.stringify(record));
  await rm(join(directory, "report.md"));
  expect(await runCli(["report", directory], io)).not.toBe(0);
  expect(errors.join("\n")).toMatch(/invalid memory result/i);
  await expect(readFile(join(directory, "report.md"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("a process-per-attempt scheduler rejects shared resources before dry-run or job submission", async () => {
  const { run, file, errors } = await fixture();
  await writeFile(file, await readFile(file, "utf8") + "\nscheduler: ray\n");
  expect(await run("--dry-run")).not.toBe(0);
  expect(errors.join("\n")).toContain("cannot retain shared resources");
});

test("a changed resource policy cannot resume a locked run", async () => {
  const { root, run, errors } = await fixture();
  expect(await run(), errors.join("\n")).toBe(0);
  const directory = join(root, "results", (await readdir(join(root, "results")))[0]!);
  const path = join(directory, "manifest.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  expect(manifest.protocol.resourceDigest).toMatch(/^[a-f0-9]{64}$/u);
  manifest.protocol.resourceDigest = "0".repeat(64);
  await writeFile(path, JSON.stringify(manifest));
  expect(await run("--resume")).not.toBe(0);
  expect(errors.join("\n")).toContain("resources");
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual(manifest);
}, 30000);
