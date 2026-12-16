import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { runCli } from "../../src/cli/main.js";
import { safeTaskKey } from "../../src/core/artifacts/artifacts.js";

test("an external operator source supplies its own candidate and evaluator without a model or kernel implementation", async () => {
  const root = await mkdtemp(join(tmpdir(), "operator-contract-"));
  const errors: string[] = [];
  const io = { out: () => {}, error: (message: string) => { errors.push(message); } };
  try {
    const patch = join(import.meta.dirname, "../fixtures/operator/patch.yaml");
    const config = join(root, "experiment.yaml");
    await writeFile(config, "benchmark: vector-sum\noutput: { directory: ./results }\n");
    const args = ["run", config, "--patch", patch];
    expect(await runCli([...args, "--dry-run"], io), errors.join("\n")).toBe(0);
    expect(await runCli(args, io), errors.join("\n")).toBe(0);
    const [run] = await readdir(join(root, "results"));
    if (!run) throw new Error("No operator run");
    const directory = join(root, "results", run);
    const parent = join(directory, "kernels", safeTaskKey("addition"), "attempts");
    const [attempt] = await readdir(parent);
    if (!attempt) throw new Error("No operator attempt");
    const record = JSON.parse(await readFile(join(parent, attempt, "result.json"), "utf8"));
    expect(record).toMatchObject({
      executionStatus: "completed", cleanupStatus: "cleaned", assessment: { status: "valid", passed: true },
      result: { schema: "operator.evaluation", version: 1, payload: { passed: true, details: { observed: 5 } } },
    });
    expect(record.assessment).not.toHaveProperty("score");
    expect(await runCli(["report", directory], io), errors.join("\n")).toBe(0);
    expect(await runCli([...args, "--resume"], io), errors.join("\n")).toBe(0);
    expect(await readdir(parent)).toEqual([attempt]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
