import { expect, test } from "vitest";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalRunStore } from "../../src/plugins/stores/local.js";
import { validateSnapshot } from "../../src/core/results/codec.js";
import { harnessCodec, harnessResult } from "../../src/domains/harness/result.js";
import { mixedSnapshot } from "../fixtures/results/mixed-run/fixture.js";
import { storeRun } from "../fixtures/results/store-fixture.js";

test.each([1, 2, 3, 5, undefined])("rejects unsupported format %s before acquiring a lock", async schemaVersion => {
  const root = await mkdtemp(join(tmpdir(), "unsupported-run-"));
  try {
    const original = JSON.stringify({ ...storeRun, schemaVersion });
    await writeFile(join(root, "manifest.json"), original);
    await writeFile(join(root, ".writer.lock"), "preserve");
    await expect(new LocalRunStore().open(root)).rejects.toThrow(/Unsupported run format/);
    expect(await readFile(join(root, "manifest.json"), "utf8")).toBe(original);
    expect(await readFile(join(root, ".writer.lock"), "utf8")).toBe("preserve");
    expect((await readdir(root)).sort()).toEqual([".writer.lock", "manifest.json"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("offline consumers reject a different run or domain version even with a custom store", () => {
  const snapshot = structuredClone(mixedSnapshot);
  validateSnapshot(snapshot, harnessCodec);
  const record = snapshot.records[0]!;
  record.result!.version += 1;
  expect(() => harnessResult(record)).toThrow("Unsupported domain result version");
  expect(() => validateSnapshot(snapshot, harnessCodec)).toThrow(/domain result/);
  const incompatible = structuredClone(mixedSnapshot);
  Object.assign(incompatible.run, { schemaVersion: 1 });
  expect(() => validateSnapshot(incompatible, harnessCodec)).toThrow("Unsupported run format");
});
