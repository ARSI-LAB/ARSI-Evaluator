import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { RecommendationWorker } from "../../src/domains/inference-engine/drivers/recommendation-worker.js";

test("GR worker rejects a mismatched result, stops on cancellation and releases its child on close", async () => {
  const root = await mkdtemp(join(tmpdir(), "gr-worker-"));
  const runner = join(root, "worker.py");
  const client = new RecommendationWorker(process.platform === "win32" ? "python" : "python3", runner);
  const signal = new AbortController().signal;
  const failure = (reason: string) => new Error(reason);
  const pid = async () => {
    const result = await client.measure({}, signal, failure);
    if (typeof result.pid !== "number") throw new Error("Missing test PID");
    return result.pid;
  };
  try {
    await writeFile(runner, `
import json, os, sys, time
from pathlib import Path
for line in sys.stdin:
    request = json.loads(line)
    mode = request["config"].get("mode")
    if mode == "stall":
        Path("waiting").touch()
        time.sleep(60)
    if mode == "error":
        sys.exit("fixture exit")
    if mode == "invalid":
        print("sensitive invalid output", flush=True)
        continue
    print(json.dumps({"id": -1 if mode == "wrong" else request["id"], "result": {"pid": os.getpid()}}), flush=True)
`);
    const first = await pid();
    expect(await pid()).toBe(first);
    await expect(client.measure({ mode: "wrong" }, signal, failure)).rejects.toThrow(/Mismatched/);
    expect(() => process.kill(first, 0)).toThrow();
    await expect(client.measure({ mode: "error" }, signal, failure)).rejects.toThrow(/fixture exit/);
    await expect(client.measure({ mode: "invalid" }, signal, failure)).rejects.toThrow(/^Malformed GR worker reply$/u);
    const second = await pid();
    const controller = new AbortController();
    const pending = client.measure({ mode: "stall" }, controller.signal, failure);
    await vi.waitFor(() => expect(existsSync(join(root, "waiting"))).toBe(true), { timeout: 5000 });
    controller.abort(new Error("point cancelled"));
    await expect(pending).rejects.toThrow("point cancelled");
    expect(() => process.kill(second, 0)).toThrow();
    const final = await pid();
    await client.close(signal);
    expect(() => process.kill(final, 0)).toThrow();
  } finally {
    await client.close(AbortSignal.abort());
    await rm(root, { recursive: true, force: true });
  }
}, 15000);
