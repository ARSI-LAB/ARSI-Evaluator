import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { buildMetricsIndex, readMetricsCategory, readMetricsIndex } from "../../src/index.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const snapshotDigest = "a".repeat(64);
const service = JSON.stringify({
  schemaVersion: 1,
  snapshotDigest,
  points: [{ concurrency: 1, status: "measured", performance: { values: {} } }],
}, null, 2) + "\n";

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "evaluator-metrics-index-"));
  roots.push(root);
  await mkdir(join(root, "metrics/service"), { recursive: true });
  await writeFile(join(root, "metrics/service/requests.json"), service);
  const index = buildMetricsIndex(
    snapshotDigest,
    { task: 1 },
    ["service/requests", "hardware/hbm"],
    [{ path: "service/requests", status: { c1: "measured" }, contents: service }],
  );
  await writeFile(join(root, "metrics/index.json"), JSON.stringify(index, null, 2) + "\n");
  return root;
}

describe("versioned metrics index", () => {
  test("publishes point coverage and verifies category content", async () => {
    const root = await fixture();
    const index = await readMetricsIndex(root, snapshotDigest);
    expect(index).toMatchObject({
      schemaVersion: 2,
      points: [{ taskId: "task", concurrency: 1, directory: "c1" }],
      coverage: { total: 1, measured: 1, partial: 0, unavailable: 0, disabled: 0 },
      files: {
        "hardware/hbm": { path: null, sha256: null, sizeBytes: null, status: { c1: "unavailable" } },
      },
    });
    const category = await readMetricsCategory(root, "service/requests", snapshotDigest);
    expect(category.document).toMatchObject({ snapshotDigest, points: [{ concurrency: 1, status: "measured" }] });
  });

  test("rejects a category that changed after publication", async () => {
    const root = await fixture();
    await writeFile(join(root, "metrics/service/requests.json"), service.replace("measured", "partial"));
    await expect(readMetricsCategory(root, "service/requests", snapshotDigest)).rejects.toThrow(/size or SHA-256/);
  });

  test("rejects path escape and unsupported schema versions", async () => {
    const root = await fixture();
    const path = join(root, "metrics/index.json");
    const index = JSON.parse(await readFile(path, "utf8"));
    index.files["service/requests"].path = "../requests.json";
    await writeFile(path, JSON.stringify(index));
    await expect(readMetricsIndex(root, snapshotDigest)).rejects.toThrow(/not canonical/);

    index.schemaVersion = 99;
    await writeFile(path, JSON.stringify(index));
    await expect(readMetricsIndex(root)).rejects.toThrow(/Unsupported metrics index schemaVersion/);
  });

  test("requires unavailable profiling categories to retain a reason", async () => {
    const root = await fixture();
    const path = join(root, "metrics/hardware");
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "hbm.json"), JSON.stringify({
      schemaVersion: 1,
      snapshotDigest,
      points: [{ concurrency: 1, status: "unavailable" }],
    }));
    const indexPath = join(root, "metrics/index.json");
    const index = JSON.parse(await readFile(indexPath, "utf8"));
    const contents = await readFile(join(path, "hbm.json"), "utf8");
    Object.assign(index.files["hardware/hbm"], {
      path: "hardware/hbm.json",
      sha256: (await import("node:crypto")).createHash("sha256").update(contents).digest("hex"),
      sizeBytes: Buffer.byteLength(contents),
      status: { c1: "unavailable" },
    });
    await writeFile(indexPath, JSON.stringify(index));
    await expect(readMetricsCategory(root, "hardware/hbm", snapshotDigest)).rejects.toThrow(/needs an unavailable reason/);
  });

  test("an invalid optional category does not block a valid performance category", async () => {
    const root = await fixture();
    const path = join(root, "metrics/hardware");
    await mkdir(path, { recursive: true });
    const invalid = JSON.stringify({
      schemaVersion: 1,
      snapshotDigest,
      points: [{ concurrency: 1, status: "unavailable" }],
    });
    await writeFile(join(path, "hbm.json"), invalid);
    const indexPath = join(root, "metrics/index.json");
    const index = JSON.parse(await readFile(indexPath, "utf8"));
    Object.assign(index.files["hardware/hbm"], {
      path: "hardware/hbm.json",
      sha256: (await import("node:crypto")).createHash("sha256").update(invalid).digest("hex"),
      sizeBytes: Buffer.byteLength(invalid),
      status: { c1: "unavailable" },
    });
    await writeFile(indexPath, JSON.stringify(index));

    await expect(readMetricsIndex(root, snapshotDigest)).resolves.toMatchObject({ schemaVersion: 2 });
    await expect(readMetricsCategory(root, "service/requests", snapshotDigest)).resolves.toMatchObject({
      document: { snapshotDigest },
    });
    await expect(readMetricsCategory(root, "hardware/hbm", snapshotDigest)).rejects.toThrow(
      /needs an unavailable reason/,
    );
  });

  test("keeps v1 indexes readable for historical runs", async () => {
    const root = await mkdtemp(join(tmpdir(), "evaluator-metrics-v1-"));
    roots.push(root);
    await mkdir(join(root, "metrics/service"), { recursive: true });
    await writeFile(join(root, "metrics/service/requests.json"), service);
    await writeFile(join(root, "metrics/index.json"), JSON.stringify({
      schemaVersion: 1,
      snapshotDigest,
      files: { "service/requests": { path: "service/requests.json" } },
    }));
    const category = await readMetricsCategory(root, "service/requests", snapshotDigest);
    expect(category.index.schemaVersion).toBe(1);
    expect(category.document).toMatchObject({ snapshotDigest });
  });
});
