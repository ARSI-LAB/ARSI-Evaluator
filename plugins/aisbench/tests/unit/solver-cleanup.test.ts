import { expect, test, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AisbenchSshDriver } from "../../driver.js";
import { AisbenchRemoteClient } from "../../ssh/client.js";
import { parseAisbenchSshConfig } from "../../config.js";
import { bundleDigest } from "../../ssh/bundle.js";
import type { EnvironmentSession } from "arsi-evaluator";

const unused = async (): Promise<never> => { throw new Error("Unexpected local environment call"); };
const session: EnvironmentSession = { id: "local", workdir: "/unused", executionOutputDir: "/unused", validationOutputDir: "/unused", metadata: {}, start: unused, upload: unused, download: unused, exportState: unused, restoreState: unused, dispose: unused };

test.each([true, false])("transport failure reconciles remote ownership; terminal=%s", async terminal => {
  const directory = await mkdtemp(join(tmpdir(), "aisbench-cleanup-"));
  const config = parseAisbenchSshConfig({ remote: { ssh: { host: "fixture", user: "bench" }, pythonExecutable: "/env/python", aisbenchWorkPath: "/bench", aisbenchVersion: "1", workRoot: "/jobs" }, tokenizerPath: "/model" });
  const solver = new AisbenchSshDriver(config, { services: { default: { model: { name: "fixture", endpoint: "http://127.0.0.1:8000/v1", provider: null, api: null }, auth: { value: "fixture-secret", reference: null } } }, serviceName: "default", configDirectory: directory, resolvePath: path => path });
  vi.spyOn(AisbenchRemoteClient.prototype, "deploy").mockResolvedValue();
  const call = vi.spyOn(AisbenchRemoteClient.prototype, "call").mockResolvedValue({});
  vi.spyOn(AisbenchRemoteClient.prototype, "download").mockResolvedValue();
  const status = (state: string) => ({ state, phase: "solve", heartbeat: null, exitCode: null, log: "", offset: 0 });
  vi.spyOn(AisbenchRemoteClient.prototype, "status")
    .mockResolvedValueOnce(status("missing"))
    .mockRejectedValueOnce(new Error("transport disconnected"))
    .mockResolvedValueOnce(status(terminal ? "cancelled" : "running"));
  try {
    const work = solver.runWorkload({ id: "task", label: "fixture", payload: { kind: "aisbench", schemaVersion: 2,
      native: { remoteConfigFile: "/fixture.py" }, files: [], bundleDigest: await bundleDigest() } }, session, {
      key: { runId: "run", unitId: "task", attemptId: "attempt" },
      paths: { root: directory, execution: join(directory, "agent"), products: join(directory, "artifacts"), validation: join(directory, "verifier") },
      signal: new AbortController().signal,
    });
    if (terminal) await expect(work).rejects.toThrow("transport disconnected");
    else await expect(work).rejects.toMatchObject({ code: "CLEANUP_FAILED", cause: { errors: [expect.objectContaining({
      message: "transport disconnected" }), expect.any(Error)] } });
    expect(call.mock.calls.map(args => args[0])).toEqual(["start", "cancel"]);
    const trajectory = await readFile(join(directory, "agent/trajectory.json"), "utf8");
    const doc = JSON.parse(trajectory);
    expect(doc.extra.complete).toBe(false);
    expect(doc.steps[0]).toMatchObject({ source: "system", extra: { type: "start" } });
    expect(doc.steps).toContainEqual(expect.objectContaining({ source: "user", message: "fixture" }));
    expect(doc.steps.at(-1)).toMatchObject({ source: "system", extra: { type: "error" } });
    const sessionLog = await readFile(join(directory, "agent/session.jsonl"), "utf8");
    expect(sessionLog.trimEnd().split("\n").map(line => JSON.parse(line).operation)).toEqual(["deploy", "status", "start"]);
    expect(sessionLog).not.toContain("fixture-secret");
    const marker = readFile(join(directory, "performance/cleanup-unconfirmed.json"), "utf8");
    if (terminal) await expect(marker).rejects.toMatchObject({ code: "ENOENT" });
    else expect(JSON.parse(await marker).jobDir).toContain("/jobs/");
  } finally { vi.restoreAllMocks(); await rm(directory, { recursive: true, force: true }); }
});
