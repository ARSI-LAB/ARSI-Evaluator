import { reporting } from "../../src/domains/harness/reporting.js";
import { harnessCodec, harnessResult } from "../../src/domains/harness/result.js";
import { fixtureFailure } from "../fixtures/results/store-fixture.js";
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm, access, symlink, rename } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, test } from "vitest";
import { LocalRunStore } from "../../src/plugins/stores/local.js";
import { createDistributedReceiver } from "../../src/plugins/stores/distributed-receiver.js";
import { RequestRecorder } from "../../src/core/artifacts/request-observations.js";
import { startTiming } from "../../src/runtimes/shared/request-timing.mjs";
import { buildFileManifest as inventory } from "../../src/core/artifacts/artifacts.js";
import { storeRun, storeKey, storeRecord, fixtureTrajectory } from "../fixtures/results/store-fixture.js";
import { loadConfig as readConfig } from "../../src/application/config.js";
// These tests exercise assembly validation separately from structural configuration loading.
const loadConfig = (path: string, overrides: Parameters<typeof readConfig>[1], env: Parameters<typeof readConfig>[2]) =>
  readConfig(path, overrides, env, { validatePlugins: false });
import { bootstrap } from "../../src/application/plugins/bootstrap.js";
import { saveReport } from "../../src/application/report/index.js";
import { MarkdownReporter } from "../../src/plugins/reporters/markdown.js";

const roots: string[] = []; const stores: LocalRunStore[] = [];
function instance() { const store = new LocalRunStore(); stores.push(store); return store; }
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "evaluator-store-")); roots.push(root);
  const store = instance(); await store.create(root, structuredClone(storeRun), { model: { name: "fixture" } });
  return { root, runDir: join(root, storeRun.runId), store };
}
afterEach(async () => {
  await Promise.all(stores.splice(0).map(store => store.close()));
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

test("a receiver preserves inline observations through receipt replay and detects corruption on reopen", async () => {
  const { store, root, runDir } = await setup();
  const paths = await store.allocate(storeKey);
  const receiver = createDistributedReceiver(join(root, "transfers"), store);
  const evidence = await inventory(paths.root, []);
  const recorder = new RequestRecorder(storeKey);
  startTiming("pi", recorder.observe).finish("completed");
  expect(await recorder.seal(paths.root, evidence, true)).toBe(true);
  const upload = { ...evidence, key: storeKey, transferId: storeKey.attemptId, result: storeRecord() };
  expect(await receiver.beginUpload(upload)).toEqual({ missingPaths: [], receipt: null });
  const receipt = await receiver.commitUpload(upload.transferId);
  expect(receipt.accepted).toBe(true);
  expect((await receiver.beginUpload(upload)).receipt).toEqual(receipt);
  const path = join(paths.root, "files.json");
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual(evidence);
  await store.close();
  const reopened = instance();
  await reopened.open(runDir);
  expect((await reopened.snapshot()).records).toEqual([storeRecord()]);
  await writeFile(path, JSON.stringify({ ...evidence, inlineObservations: { ...evidence.inlineObservations, sha256: "0".repeat(64) } }));
  await expect(reopened.snapshot()).rejects.toThrow(/checksum/u);
});

test("uncommitted attempts do not score, committed results survive reopen", async () => {
  const { store, runDir } = await setup(); const paths = await store.allocate(storeKey);
  await mkdir(join(paths.root, "agent"), { recursive: true });
  await writeFile(join(paths.root, "agent", "stderr.log"), "persisted");
  expect((await store.snapshot()).pendingUnitIds).toEqual(storeRun.units.map(unit => unit.id));
  expect((await store.listAttempts())[0]).toMatchObject({ key: storeKey, ordinal: 1, record: null });
  await store.commit(storeRecord(), await buildFileManifest(paths.root, []));
  await store.close(); const reopened = instance(); await reopened.open(runDir);
  const snapshot = await reopened.snapshot();
  expect(snapshot.records).toEqual([storeRecord()]); expect(snapshot.pendingUnitIds).toEqual(["b"]);
  expect(await readFile(join(paths.root, "agent", "stderr.log"), "utf8")).toBe("persisted");
});

test.each([
  {},
  { source: "", revision: "fixed", files: [], metadata: {} },
  { source: "fixture", revision: "", files: [], metadata: {} },
  { source: "fixture", revision: "opaque-revision", files: {}, metadata: {} },
  { source: "fixture", revision: "opaque-revision", files: [{ path: "data", origin: "", sha256: "a".repeat(64) }], metadata: {} },
  { source: "fixture", revision: "opaque-revision", files: [{ path: "data", origin: "https://fixture.invalid/data", sha256: "not-a-sha256" }], metadata: {} },
  { source: "fixture", revision: "opaque-revision", files: [], metadata: { invalid: undefined } },
])("create rejects a structurally invalid source lock before publishing a run (%#)", async source => {
  const root = await mkdtemp(join(tmpdir(), "evaluator-store-invalid-source-")); roots.push(root);
  const store = instance();
  await expect(store.create(root, { ...storeRun, source } as typeof storeRun, {}))
    .rejects.toMatchObject({ code: "STORE_RECORD_INVALID" });
  await expect(access(join(root, storeRun.runId, "manifest.json"))).rejects.toThrow();
});

test("open rejects a source lock corrupted after a valid run was closed", async () => {
  const { store, runDir } = await setup(); await store.close();
  await writeFile(join(runDir, "manifest.json"), JSON.stringify({ ...storeRun, source: {} }));
  await expect(instance().open(runDir)).rejects.toMatchObject({ code: "STORE_RECORD_INVALID" });
});

test("run manifests preserve absolute plugin patch provenance and reject relative paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "evaluator-store-patch-path-")); roots.push(root);
  const manifest = {
    ...structuredClone(storeRun),
    pluginRuntime: {
      configDirectory: root,
      patchPath: join(root, "plugins", "cordis.patch.yaml"),
      entries: [],
    },
  };
  const store = instance();
  await store.create(root, manifest, {});
  await store.close();
  const reopened = instance();
  expect(await reopened.open(join(root, storeRun.runId))).toMatchObject({
    pluginRuntime: { patchPath: manifest.pluginRuntime.patchPath },
  });
  await reopened.close();

  const invalidRoot = await mkdtemp(join(tmpdir(), "evaluator-store-patch-path-invalid-")); roots.push(invalidRoot);
  await expect(instance().create(invalidRoot, {
    ...structuredClone(storeRun),
    pluginRuntime: { configDirectory: invalidRoot, patchPath: "plugins/cordis.patch.yaml", entries: [] },
  }, {})).rejects.toMatchObject({ code: "STORE_RECORD_INVALID" });
});

test("one live writer owns the run and close does not release another writer's lock", async () => {
  const { store, runDir } = await setup(); const competitor = instance();
  await expect(competitor.open(runDir)).rejects.toThrow(/lock|writer/i);
  await competitor.close(); await expect(instance().open(runDir)).rejects.toThrow(/lock|writer/i);
  await store.close(); await expect(instance().open(runDir)).resolves.toMatchObject({ runId: "run-1" });
});

test("attempt allocation rejects reuse and traversal without overwriting evidence", async () => {
  const { store } = await setup(); const first = await store.allocate(storeKey);
  await mkdir(join(first.root, "agent"), { recursive: true });
  await writeFile(join(first.root, "agent", "keep"), "original");
  await expect(store.allocate(storeKey)).rejects.toThrow();
  await expect(store.allocate({ ...storeKey, attemptId: "../../escape" })).rejects.toThrow();
  await expect(store.allocate({ ...storeKey, runId: "different" })).rejects.toThrow();
  expect(await readFile(join(first.root, "agent", "keep"), "utf8")).toBe("original");
});

test("concurrent allocation gives independent paths and monotonic ordinals", async () => {
  const { store } = await setup();
  const paths = await Promise.all(["a1", "a2"].map(attemptId => store.allocate({ ...storeKey, attemptId })));
  expect(paths[0]?.root).not.toBe(paths[1]?.root);
  expect((await store.listAttempts()).map(attempt => attempt.ordinal)).toEqual([1, 2]);
});

test("remote admission uses the task's latest ordinal and checks that task's evidence", async () => {
  const { store, root } = await setup();
  const upload = join(root, "upload");
  await mkdir(join(upload, "agent"), { recursive: true });
  await writeFile(join(upload, "agent/log.txt"), "worker result");
  const files = await buildFileManifest(upload, []);
  const older = { ...storeKey, unitId: "b", attemptId: "z" };
  const latest = { ...older, attemptId: "a" };
  await store.allocate(older);
  const paths = await store.allocate(latest);
  const first = await store.allocate(storeKey);
  await mkdir(join(first.root, "agent"), { recursive: true });
  await writeFile(join(first.root, "agent", "log.txt"), "original");
  await store.commit(storeRecord(), await buildFileManifest(first.root, []));
  expect((await store.listAttempts()).map(item => item.key)).toEqual([storeKey, older, latest]);
  await mkdir(join(first.root, "agent"), { recursive: true });
  await writeFile(join(first.root, "agent", "log.txt"), "changed");

  expect(await store.importAttempt(storeRecord(older), files, upload)).toBe(false);
  expect(await store.importAttempt(storeRecord(latest), files, upload)).toBe(true);
  expect(await store.remoteUnitResult("b")).toBeNull();
  await store.updateRemoteAttempt({ key: latest, state: "collected", transferId: "transfer", receipt: "receipt" });
  const result = await store.remoteUnitResult("b");
  expect(result).toMatchObject({ record: storeRecord(latest), remote: { key: latest, receipt: "receipt" } });
  if (result) result.remote.receipt = "changed";
  expect((await store.remoteUnitResult("b"))?.remote.receipt).toBe("receipt");
  await expect(store.snapshot()).rejects.toThrow(/digest|checksum|changed/i);
  await mkdir(join(paths.root, "agent"), { recursive: true });
  await writeFile(join(paths.root, "agent", "log.txt"), "corrupt");
  await expect(store.remoteUnitResult("b")).rejects.toThrow(/digest|checksum|changed/i);
  await expect(store.importAttempt(storeRecord(latest), files, upload)).rejects.toThrow(/digest|checksum|changed/i);
});

test("task allocation is independent of other tasks while snapshots still verify all evidence", async () => {
  const { store } = await setup();
  const first = await store.allocate(storeKey);
  await mkdir(join(first.root, "agent"), { recursive: true });
  const artifact = join(first.root, "agent", "evidence.txt");
  await writeFile(artifact, "original");
  await store.commit(storeRecord(), await buildFileManifest(first.root, []));
  await writeFile(artifact, "changed");
  const nextKey = { ...storeKey, unitId: "b", attemptId: "b1" };
  const second = await store.allocate(nextKey);
  expect(JSON.parse(await readFile(join(second.root, "allocation.json"), "utf8"))).toMatchObject({ ordinal: 1, key: nextKey });
  const retry = await store.allocate({ ...nextKey, attemptId: "b2" });
  expect(JSON.parse(await readFile(join(retry.root, "allocation.json"), "utf8"))).toMatchObject({ ordinal: 2 });
  await expect(store.snapshot()).rejects.toThrow(/digest|checksum|changed/i);
  await expect(store.listAttempts()).rejects.toThrow(/digest|checksum|changed/i);
});

test("changed file bytes cannot be committed using an old checksum", async () => {
  const { store } = await setup(); const paths = await store.allocate(storeKey);
  await mkdir(join(paths.root, "agent"), { recursive: true });
  await writeFile(join(paths.root, "agent", "stderr.log"), "before");
  const files = await buildFileManifest(paths.root, []);
  await mkdir(join(paths.root, "agent"), { recursive: true });
  await writeFile(join(paths.root, "agent", "stderr.log"), "after");
  await expect(store.commit(storeRecord(), files)).rejects.toThrow(/digest|checksum|changed/i);
  expect((await store.snapshot()).records).toEqual([]);
});

test("failed result rename never makes an attempt visible to snapshots", async () => {
  const { store } = await setup(); const paths = await store.allocate(storeKey);
  // A real filesystem obstruction at the final commit point; no mocked RunStore methods.
  await mkdir(join(paths.root, "result.json"));
  await expect(store.commit(storeRecord(), { schemaVersion: 3, files: [], missing: [] })).rejects.toThrow(/STORE_WRITE_FAILED/);
  await rm(join(paths.root, "result.json"), { recursive: true });
  expect((await store.snapshot()).records).toEqual([]);
  expect((await store.listAttempts())[0]?.record).toBeNull();
});

test("snapshots detect tampered committed evidence", async () => {
  const { store } = await setup(); const paths = await store.allocate(storeKey);
  await mkdir(join(paths.root, "agent"), { recursive: true });
  await writeFile(join(paths.root, "agent", "stderr.log"), "before");
  await store.commit(storeRecord(), await buildFileManifest(paths.root, []));
  await mkdir(join(paths.root, "agent"), { recursive: true });
  await writeFile(join(paths.root, "agent", "stderr.log"), "corrupt");
  await expect(store.snapshot()).rejects.toThrow(/digest|checksum|changed/i);
});

test("reports share snapshot digest and stale snapshot publication is rejected", async () => {
  const { store, runDir } = await setup(); const snapshot = await store.snapshot();
  await store.saveReportBundle({ snapshotDigest: snapshot.digest, markdown: "# Result", documents: [], files: [], mode: "update" });
  const metrics = JSON.parse(await readFile(join(runDir, "metrics/index.json"), "utf8")) as { snapshotDigest: string };
  expect(metrics.snapshotDigest).toBe(snapshot.digest);
  expect(await readFile(join(runDir, "report.md"), "utf8")).toContain(snapshot.digest);
  await store.updateRun({ durationMs: 1000 });
  await expect(store.saveReportBundle({ snapshotDigest: snapshot.digest, markdown: "stale", documents: [], files: [], mode: "update" })).rejects.toThrow(/snapshot|stale/i);
});

test("commit and remote import reject unversioned errors even on a record with current outcome fields", async () => {
  const { store } = await setup(); const paths = await store.allocate(storeKey);
  for (const code of ["INTERNAL_ERROR", "PLUGIN_PRIVATE_CODE"]) {
    const value = { ...storeRecord(),
      executionStatus: "failed", assessment: { status: "unavailable", reason: "failure" }, cleanupStatus: "cleaned",
      errors: [{ phase: "solve", code, message: "invalid new record" }] };
    // JSON is an untyped boundary; bypass TypeScript deliberately to check runtime rejection.
    await expect(Reflect.apply(store.commit, store, [value, { schemaVersion: 3, files: [], missing: [] }])).rejects.toThrow(/errors/);
    await expect(Reflect.apply(store.importAttempt, store, [value, { schemaVersion: 3, files: [], missing: [] }, paths.root])).rejects.toThrow(/errors/);
  }
  expect((await store.listAttempts())[0]?.record).toBeNull();
});

test("local reads reject historical errors without rewriting the saved file", async () => {
  const { store, runDir } = await setup(); const paths = await store.allocate(storeKey);
  await store.commit(storeRecord(), { schemaVersion: 3, files: [], missing: [] });
  await store.close();
  const historical = JSON.stringify({ ...storeRecord(), schemaVersion: 1, status: "invalid",
    errors: [{ phase: "solve", code: "PRIVATE_OLD_CODE", message: "old evidence" }] });
  await writeFile(join(paths.root, "result.json"), historical);
  const reopened = instance(); await reopened.open(runDir);
  await expect(reopened.listAttempts()).rejects.toThrow(/invalid|malformed|record/i);
  expect(await readFile(join(paths.root, "result.json"), "utf8")).toBe(historical);
});

test("partial collection preserves a valid verdict and explicit missing evidence", async () => {
  const { store } = await setup(); const paths = await store.allocate(storeKey);
  const record = storeRecord();
  record.collection.groups["execution-trace"] = { status: "missing", expected: 1, collected: 0, missing: 1, incomplete: 0 };
  record.errors.push(fixtureFailure("collect", "ARTIFACT_COLLECTION_INCOMPLETE", "runner did not produce a trajectory"));
  const manifest = await buildFileManifest(paths.root, ["agent/trajectory.json"]);
  await store.commit(record, manifest);
  expect((await store.snapshot()).records[0]).toMatchObject({ executionStatus: "completed", result: { payload: { verdict: { passed: true } } } });
  await expect(access(join(paths.root, "files.json"))).resolves.toBeUndefined();
});

test("commit rejects an inventory that omits a produced file", async () => {
  const { store } = await setup(); const paths = await store.allocate(storeKey);
  await mkdir(join(paths.root, "agent"), { recursive: true });
  await writeFile(join(paths.root, "agent", "stderr.log"), "must inventory");
  await expect(store.commit(storeRecord(), { schemaVersion: 3, files: [], missing: [] })).rejects.toThrow(/inventory|unlisted/i);
});

test("commit cannot follow a task parent replaced with an external junction", async () => {
  const { store } = await setup(); const paths = await store.allocate(storeKey);
  const parent = dirname(paths.root);
  const relocated = parent + "-relocated";
  await rename(parent, relocated);
  await symlink(relocated, parent, "junction");
  await expect(store.commit(storeRecord(), { schemaVersion: 3, files: [], missing: [] })).rejects.toThrow(/symlink/i);
  await expect(access(join(relocated, storeKey.attemptId, "result.json"))).rejects.toThrow();
});

test("a declared complete trajectory requires contiguous ATIF steps, completion and native session", async () => {
  const { store } = await setup(); const paths = await store.allocate(storeKey);
  const record = storeRecord(); record.collection.groups["execution-trace"] = { status: "complete", expected: 1, collected: 1, missing: 0, incomplete: 0 };
  await mkdir(join(paths.root, "agent"), { recursive: true });
  await writeFile(join(paths.root, "agent", "session.jsonl"), "{}\n");
  await mkdir(join(paths.root, "agent"), { recursive: true });
  await writeFile(join(paths.root, "agent", "trajectory.json"), fixtureTrajectory([1, 3]));
  await expect(store.commit(record, await buildFileManifest(paths.root, []))).rejects.toThrow(/STORE_RECORD_INVALID/);
  expect((await store.snapshot()).records).toEqual([]);
  await mkdir(join(paths.root, "agent"), { recursive: true });
  await writeFile(join(paths.root, "agent", "trajectory.json"), fixtureTrajectory());
  await store.commit(record, await buildFileManifest(paths.root, []));
  expect((await store.snapshot()).records[0]?.collection.groups["execution-trace"]?.status).toBe("complete");
});

test("record identity uses key fields rather than JSON property insertion order", async () => {
  const { store } = await setup(); await store.allocate(storeKey);
  const record = storeRecord({ attemptId: storeKey.attemptId, unitId: storeKey.unitId, runId: storeKey.runId });
  await store.commit(record, { schemaVersion: 3, files: [], missing: [] });
  expect((await store.snapshot()).records[0]?.key).toEqual(storeKey);
});

test("a truncated object with only key and status is not a valid committed result", async () => {
  const { store } = await setup(); const paths = await store.allocate(storeKey);
  await store.commit(storeRecord(), { schemaVersion: 3, files: [], missing: [] });
  await writeFile(join(paths.root, "result.json"), JSON.stringify({ key: storeKey, status: "completed" }));
  await expect(store.snapshot()).rejects.toThrow(/STORE_RECORD_INVALID/);
});

test("malformed records are rejected before the final commit point", async () => {
  const { store } = await setup(); const paths = await store.allocate(storeKey);
  const malformed = { ...storeRecord(), durationMs: -1 };
  await expect(store.commit(malformed, { schemaVersion: 3, files: [], missing: [] })).rejects.toThrow(/STORE_RECORD_INVALID/);
  await expect(access(join(paths.root, "result.json"))).rejects.toThrow();
});

test.each([
  '{"seq":1,"type":"end"}\n',
  fixtureTrajectory([1, 2], { ...storeKey, unitId: "another-task" }),
  fixtureTrajectory().replaceAll("ATIF-v1.7", "unknown"),
  fixtureTrajectory().replaceAll("2026-09-18T00:00:00.000Z", "invalid"),
])("incomplete or unrelated trajectory cannot claim complete (%#)", async contents => {
  const { store } = await setup(); const paths = await store.allocate(storeKey);
  await mkdir(join(paths.root, "agent"), { recursive: true });
  await writeFile(join(paths.root, "agent", "trajectory.json"), contents);
  await mkdir(join(paths.root, "agent"), { recursive: true });
  await writeFile(join(paths.root, "agent", "session.jsonl"), "{}\n");
  const record = storeRecord(); record.collection.groups["execution-trace"] = { status: "complete", expected: 1, collected: 1, missing: 0, incomplete: 0 };
  await expect(store.commit(record, await buildFileManifest(paths.root, []))).rejects.toThrow(/STORE_RECORD_INVALID/);
});

test("rebuilding after interrupted report publication records the mixed digests", async () => {
  const { store, runDir } = await setup(); const first = await store.snapshot();
  await store.saveReportBundle({ snapshotDigest: first.digest, markdown: "# First", documents: [], files: [], mode: "update" });
  await store.updateRun({ durationMs: 20 }); const second = await store.snapshot();
  // Disk state after metrics B was renamed but the process died before publishing report B.
  await writeFile(join(runDir, "metrics/index.json"), JSON.stringify({ schemaVersion: 1, snapshotDigest: second.digest, metrics: {} }));
  await store.saveReportBundle({ snapshotDigest: second.digest, markdown: "# Rebuilt", documents: [], files: [], mode: "update" });
  const recovery = JSON.parse(await readFile(join(runDir, "report-recovery.json"), "utf8")) as Record<string, unknown>;
  expect(recovery).toMatchObject({ reason: "mixed-snapshots", status: "repaired", rebuiltDigest: second.digest });
  expect(await readFile(join(runDir, "report.md"), "utf8")).toContain(second.digest);
});

test("resume preserves prior reports and updates keep evidence links usable without new directories", async () => {
  const { store, runDir } = await setup();
  const paths = await store.allocate(storeKey);
  const record = storeRecord();
  await mkdir(join(paths.root, "agent"), { recursive: true });
  await writeFile(join(paths.root, "agent", "trajectory.json"), fixtureTrajectory());
  await mkdir(join(paths.root, "agent"), { recursive: true });
  await writeFile(join(paths.root, "agent", "session.jsonl"), "{}\n");
  record.collection.groups["execution-trace"] = { status: "complete", expected: 1, collected: 1, missing: 0, incomplete: 0 };
  record.trajectory = "agent/trajectory.json";
  await store.commit(record, await buildFileManifest(paths.root, []));
  await saveReport(store, [], new MarkdownReporter([reporting]), harnessCodec);
  const original = await readFile(join(runDir, "report.md"), "utf8");
  expect(await readdir(runDir)).not.toContain("reports");
  await saveReport(store, [], new MarkdownReporter([reporting]), harnessCodec, "resume");
  for (const location of [runDir, join(runDir, "reports/initial"), join(runDir, "reports/resume-1")]) {
    const markdown = await readFile(join(location, "report.md"), "utf8");
    const links = [...markdown.matchAll(/\]\(([^)]+)\)/gu)].map(match => match[1]!).filter(link => !link.startsWith("#"));
    expect(links.some(link => link.endsWith("result.json"))).toBe(true);
    expect(links.some(link => link.endsWith("files.json"))).toBe(true);
    expect(links.some(link => link.endsWith("agent/trajectory.json"))).toBe(true);
    for (const link of links) await access(resolve(location, link));
  }
  await saveReport(store, [], new MarkdownReporter([reporting]), harnessCodec);
  expect(await readFile(join(runDir, "reports/initial/report.md"), "utf8")).toContain("# Evaluator report");
  const archived = await readFile(join(runDir, "reports/resume-1/report.md"), "utf8");
  await store.updateRun({ durationMs: 12345 });
  await saveReport(store, [], new MarkdownReporter([reporting]), harnessCodec);
  expect(await readFile(join(runDir, "reports/resume-1/report.md"), "utf8")).not.toBe(archived);
  expect(await readFile(join(runDir, "reports/initial/report.md"), "utf8")).toBe(original.replace(/\]\((tasks\/|manifest.json|config.yaml)/gu, "](../../$1"));
  expect((await readdir(join(runDir, "reports"))).sort()).toEqual(["current.json", "initial", "resume-1"]);
  await saveReport(store, [], new MarkdownReporter([reporting]), harnessCodec, "resume");
  expect(await readFile(join(runDir, "reports/resume-1/report.md"), "utf8")).not.toBe(archived);
  expect(await readdir(join(runDir, "reports"))).toContain("resume-2");
});

test("builtin local store is selected through Cordis and disposal releases its writer lock", async () => {
  const fixture = join(import.meta.dirname, "..", "fixtures", "plugins", "valid");
  const loaded = await loadConfig(join(fixture, "experiment.yaml"), { apiKey: "fixture-secret" }, {});
  loaded.experiment.store = { name: "local", config: {} };
  const components = await bootstrap(loaded, fixture, join(fixture, "cordis.patch.yaml"));
  const root = await mkdtemp(join(tmpdir(), "evaluator-store-plugin-")); roots.push(root);
  try {
    await components.store.create(root, storeRun, loaded.persisted);
    await components.store.allocate(storeKey);
    await components.store.commit(storeRecord(), { schemaVersion: 3, files: [], missing: [] });
  } finally { await components.dispose(); }
  const reopened = instance(); await reopened.open(join(root, storeRun.runId));
  expect(harnessResult((await reopened.snapshot()).records[0])?.verdict?.passed).toBe(true);
});

test("run identity is persisted, reopened and validated at the manifest boundary", async () => {
  const identity = { evaluator: { name: "arsi-evaluator", version: "0.1.0" }, runtime: { node: "v24.0.0", platform: "linux", arch: "x64" } };
  const root = await mkdtemp(join(tmpdir(), "evaluator-store-identity-")); roots.push(root);
  const store = instance(); await store.create(root, { ...structuredClone(storeRun), identity }, {});
  await store.close(); const reopened = instance(); await reopened.open(join(root, storeRun.runId));
  expect((await reopened.snapshot()).run.identity).toEqual(identity);
  for (const invalid of [{}, { ...identity, extra: "x" }, { ...identity, evaluator: { name: "", version: "1" } }, { ...identity, runtime: { node: "v24", platform: "linux" } }]) {
    const other = await mkdtemp(join(tmpdir(), "evaluator-store-bad-identity-")); roots.push(other);
    await expect(instance().create(other, { ...structuredClone(storeRun), identity: invalid } as typeof storeRun, {}))
      .rejects.toMatchObject({ code: "STORE_RECORD_INVALID" });
  }
});


test("resume reports reject a directory junction outside the run", async () => {
  const { store, runDir } = await setup();
  const outside = await mkdtemp(join(tmpdir(), "report-outside-")); roots.push(outside);
  await symlink(outside, join(runDir, "reports"), process.platform === "win32" ? "junction" : "dir");
  const snapshot = await store.snapshot();
  await expect(store.saveReportBundle({ snapshotDigest: snapshot.digest, markdown: "# Report", documents: [], files: [], mode: "resume" })).rejects.toThrow("Symlink evidence rejected");
  await expect(access(join(outside, "resume-1"))).rejects.toThrow();
});

test("resume relocates custom evidence links but keeps bundle links and external URLs", async () => {
  const { store, runDir } = await setup();
  await writeFile(join(runDir, "custom.log"), "saved evidence");
  const snapshot = await store.snapshot();
  const markdown = "[custom](custom.log) [metrics](metrics/index.json) [section](#details) [external](https://example.com/)";
  await store.saveReportBundle({ snapshotDigest: snapshot.digest, markdown: markdown, documents: [], files: [], mode: "resume" });
  const report = await readFile(join(runDir, "reports/resume-1/report.md"), "utf8");
  expect(report).toContain("[custom](../../custom.log)");
  expect(report).toContain("[metrics](metrics/index.json)");
  expect(report).toContain("[section](#details)");
  expect(report).toContain("[external](https://example.com/)");
  await rm(join(runDir, "reports/resume-1"), { recursive: true });
  await store.saveReportBundle({ snapshotDigest: snapshot.digest, markdown: markdown, documents: [], files: [], mode: "update" });
  expect(await readFile(join(runDir, "reports/resume-1/report.md"), "utf8")).toBe(report);
  const outside = await mkdtemp(join(tmpdir(), "report-current-outside-")); roots.push(outside);
  await rm(join(runDir, "reports/resume-1"), { recursive: true });
  await symlink(outside, join(runDir, "reports/resume-1"), process.platform === "win32" ? "junction" : "dir");
  await expect(store.saveReportBundle({ snapshotDigest: snapshot.digest, markdown: markdown, documents: [], files: [], mode: "update" })).rejects.toThrow("Symlink evidence rejected");
  expect(await readdir(outside)).toEqual([]);
});

async function buildFileManifest(...args: Parameters<typeof inventory>) {
  const result = await inventory(...args);
  for (const file of result.files) {
    if (file.path === "agent/trajectory.json") Object.assign(file, {kind:"trajectory", format:"atif", required:true, sessionPath:"agent/session.jsonl"});
    if (file.path === "agent/session.jsonl") file.kind = "session";
  }
  return result;
}

test("a broken metric or duplicate output preserves the current index and marks publication incomplete", async () => {
  const { store, runDir } = await setup();
  const { digest } = await store.snapshot();
  const file = { category: "quality", group: "recall", version: 1, scope: "selected-results" as const,
    provider: "memory", status: "unavailable" as const, data: null,
    definitions: [{ id: "sample", unit: "ratio", version: 1, population: "queries", aggregation: "ratio", samples: 0 }] };
  const bundle = { snapshotDigest: digest, documents: [], markdown: "Report", mode: "update" as const };
  for (const files of [[file, file], [{ ...file, group: "con" }], [{ ...file, group: "../escape" }]]) {
    await expect(store.saveReportBundle({ ...bundle, files })).rejects.toThrow(/metric file/i);
    expect(JSON.parse(await readFile(join(runDir, "publication.json"), "utf8")).complete).toBe(false);
    const lines = (await readFile(join(runDir, "results.jsonl"), "utf8")).trim().split("\n");
    expect(lines.map(line => JSON.parse(line).unitId)).toEqual(storeRun.units.map(unit => unit.id));
  }
  await store.saveReportBundle({ ...bundle, files: [file] });
  const index = JSON.parse(await readFile(join(runDir, "metrics/index.json"), "utf8"));
  expect(index.files["quality/recall"]).toMatchObject({ path: null, status: "unavailable" });
  await writeFile(join(runDir, "results.jsonl"), "bad");
  await store.close();
  const reopened = instance();
  await reopened.open(runDir);
  expect(JSON.parse(await readFile(join(runDir, "report-recovery.json"), "utf8"))).toMatchObject({
    reason: "mixed-snapshots", status: "detected",
  });
});
