import { workspaceIdentity } from "../../src/plugins/environments/local/environment.js";
import { afterEach, expect, test } from "vitest";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasPendingResources, prepareRecovery, trackResource, withJournal } from "../../src/core/resources/recovery.js";
import { processIdentity, recoverProcess } from "../../src/infrastructure/process/identity.js";
import { assertEnvironmentAccess, executionAccess, privateAccess } from "../../src/core/validation/environment-access.js";
import { renderReportSection } from "../../src/plugins/reporters/blocks.js";
import type { RecoveryRecord } from "../../src/core/contracts/resources.js";

const key = { runId: "run", unitId: "unit", attemptId: "old" };
const signal = new AbortController().signal;
const root = await mkdtemp(join(tmpdir(), "resource-state-"));
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

test("restart confirms operations before reclaiming their workspace and never trusts a different attempt", async () => {
  const calls: string[] = [];
  const receipt = { provider: "workspace", targetDigest: "a".repeat(64), operationId: "safe" };
  await withJournal(key, async () => {
    await expect(trackResource(receipt, "run", "borrowed")).rejects.toThrow(/Borrowed/);
    await expect(trackResource({ ...receipt, operationId: "../escape" }, "stage", "owned")).rejects.toThrow(/Invalid/);
    await trackResource(receipt, "attempt", "owned");
    await trackResource({ ...receipt, provider: "session" }, "stage", "operation");
  }, root);
  let owned = false;
  const provider = { async recoverResource(record: RecoveryRecord) {
    calls.push(record.provider);
    return owned ? "confirmed" as const : "unknown" as const;
  } };
  await prepareRecovery([{ ...key, attemptId: "different" }], [provider], signal, root);
  expect(calls).toEqual([]);
  await expect(prepareRecovery([key], [provider], signal, root)).rejects.toThrow(/Cannot confirm session/);
  expect(calls).toEqual(["session"]);
  owned = true;
  const recovery = await prepareRecovery([key], [provider], signal, root);
  expect(recovery.proofs.has(key)).toBe(true);
  await recovery.retire();
  expect(calls).toEqual(["session", "session", "workspace"]);
  expect(await readdir(root)).toEqual([]);
});

test("a damaged receipt prevents destructive recovery", async () => {
  const handle = await withJournal(key, () => trackResource({ provider: "job", operationId: "id",
    targetDigest: "1".repeat(64) }, "stage", "owned"), root);
  const path = join(root, (await readdir(root))[0]!, handle!.identity.resourceId + ".json");
  await writeFile(path, JSON.stringify({ ...handle!.identity, owner: { ...key, runId: "another" } }));
  await expect(prepareRecovery([key], [], signal, root)).rejects.toThrow(/Invalid resource identity/);
});

test.skipIf(process.platform !== "linux")("a reused PID is left alone, but a matching process group is reclaimed", async () => {
  const proc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  await once(proc, "spawn");
  const pid = proc.pid!;
  const record: RecoveryRecord = { schemaVersion: 1, owner: key, resourceId: "fixture", scope: "stage",
    ownership: "owned", provider: "process", targetDigest: "0".repeat(64), operationId: String(pid) };
  try {
    expect(await recoverProcess(record, signal)).toBe("unknown");
    expect(proc.exitCode).toBeNull();
    record.targetDigest = processIdentity(pid)!;
    expect(await recoverProcess(record, signal)).toBe("confirmed");
    expect(proc.signalCode).toBe("SIGTERM");
  } finally { if (proc.exitCode === null && !proc.signalCode) proc.kill(); }
});

test("environment rights are independent of stage names and include service build contexts", () => {
  const spec = { workdir: ".", initialFiles: [], runtime: [], image: null };
  const build = { context: "tests", sourceHash: "hash", dockerfile: "Dockerfile", visibility: "verifier" as const };
  assertEnvironmentAccess({ ...spec, build }, privateAccess);
  expect(() => assertEnvironmentAccess({ ...spec, build }, executionAccess)).toThrow(/private/);
  expect(() => assertEnvironmentAccess(spec, { ...privateAccess, authentication: "runtime" })).toThrow(/credentials/);
  expect(() => assertEnvironmentAccess({ ...spec, network: "host" }, { ...executionAccess, network: "none" })).toThrow(/Network/);
  expect(() => assertEnvironmentAccess(spec, { ...executionAccess, outputs: "validation" })).toThrow(/Output/);
});

test("report cells preserve raw data, reject malformed rows and resolve evidence under the selected run", () => {
  const columns = ["label", "evidence"];
  const report = renderReportSection({ id: "sample", blocks: [{ type: "table", columns, rows: [
    ["a | b", { label: "raw", path: "observations/log (1).txt" }],
  ] }] }, "../../");
  expect(report[2]).toContain("a \\| b");
  expect(report[2]).toContain("../../observations/log%20%281%29.txt");
  expect(() => renderReportSection({ id: "bad", blocks: [{ type: "table", columns, rows: [["short"]] }] })).toThrow(/width/);
  expect(() => renderReportSection({ id: "bad", blocks: [{ type: "evidence", label: "file", path: "../private" }] })).toThrow();
});

test("a worker remount preserves workspace ownership but a replacement directory loses it", () => {
  const path = "/tmp/arsi-evaluator-local-BAXpBN";
  const stat = { dev: 171n, uid: 0n, ino: 7256604n, birthtimeNs: 1797506645108459548n };
  const expected = workspaceIdentity(path, stat);
  expect(workspaceIdentity(path, { ...stat, dev: 134n })).toBe(expected);
  for (const change of [{ uid: 1n }, { ino: stat.ino + 1n }, { birthtimeNs: stat.birthtimeNs + 1n }])
    expect(workspaceIdentity(path, { ...stat, ...change })).not.toBe(expected);
  expect(workspaceIdentity(path + "2", stat)).not.toBe(expected);
  expect(workspaceIdentity(path, { ...stat, birthtimeNs: 0n })).not.toBe(
    workspaceIdentity(path, { ...stat, birthtimeNs: 0n, dev: 134n }));
});

test("provider receipts survive interruption between confirmation and manifest persistence", async () => {
  const receipt = { provider: "session", targetDigest: "a".repeat(64), operationId: "one" };
  const create = (operationId: string) => withJournal(key, () => trackResource({ ...receipt, operationId }, "stage", "owned"), root);
  const calls: string[] = [];
  const provider = { async recoverResource(record: RecoveryRecord) {
    calls.push(record.operationId);
    return "confirmed" as const;
  } };
  await create("first");
  const interrupted = await prepareRecovery([key], [provider], signal, root);
  await create("second");
  const resumed = await prepareRecovery([key], [provider], signal, root);
  expect(resumed.proofs.get(key)?.resources).toHaveLength(2);
  expect(resumed.proofs.get(key)?.resources).toEqual(expect.arrayContaining(interrupted.proofs.get(key)!.resources));
  expect(calls).toEqual(["first", "second"]);
  expect(await hasPendingResources(resumed.proofs.get(key)!, root)).toBe(false);
  expect(await readdir(root)).toEqual([]);
});
