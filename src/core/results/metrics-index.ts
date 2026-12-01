import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { checkedPath, measurementDirectory } from "../artifacts/artifacts.js";
import type { JsonValue } from "../contracts/task.js";

type JsonObject = Record<string, JsonValue>;

export type MetricStatus = "measured" | "partial" | "unavailable" | "disabled";

export type MetricsIndexFile = {
  path: string | null;
  sha256: string | null;
  sizeBytes: number | null;
  status: Record<string, MetricStatus>;
};

export type MetricsIndexPoint = {
  taskId: string;
  concurrency: number | null;
  directory: string;
};

export type MetricsCoverage = Record<MetricStatus | "total", number>;

export type MetricsIndexV2 = {
  schemaVersion: 2;
  snapshotDigest: string;
  points: MetricsIndexPoint[];
  coverage: MetricsCoverage;
  files: Record<string, MetricsIndexFile>;
};

export type MetricsIndexV1 = {
  schemaVersion: 1;
  snapshotDigest: string;
  files: Record<string, { path: string | null; status?: Record<string, MetricStatus> }>;
};

export type MetricsIndex = MetricsIndexV1 | MetricsIndexV2;

const statuses = new Set<MetricStatus>(["measured", "partial", "unavailable", "disabled"]);
const digestPattern = /^[a-f0-9]{64}$/u;
const categoryPattern = /^[a-z]+\/[a-z]+$/u;

function record(value: unknown, path: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${path} must be an object`);
  return value as JsonObject;
}

function text(value: unknown, path: string): string {
  if (typeof value !== "string" || !value) throw new TypeError(`${path} must be a non-empty string`);
  return value;
}

function digest(value: unknown, path: string): string {
  const result = text(value, path);
  if (!digestPattern.test(result)) throw new TypeError(`${path} must be a SHA-256 digest`);
  return result;
}

function safeCategory(value: string): string {
  if (!categoryPattern.test(value)) throw new TypeError(`Invalid metric category path: ${value}`);
  return value;
}

function statusMap(value: unknown, path: string): Record<string, MetricStatus> {
  const source = record(value, path);
  const result: Record<string, MetricStatus> = {};
  for (const [key, raw] of Object.entries(source)) {
    if (!statuses.has(raw as MetricStatus)) throw new TypeError(`${path}.${key} has an invalid status`);
    result[key] = raw as MetricStatus;
  }
  return result;
}

function sha256(contents: string): string {
  return createHash("sha256").update(contents).digest("hex");
}

export function buildMetricsIndex(
  snapshotDigest: string,
  points: Record<string, number | null>,
  requestedMetrics: readonly string[],
  files: readonly { path: string; status: Record<string, string>; contents: string | null }[],
): MetricsIndexV2 {
  const snapshot = digest(snapshotDigest, "snapshotDigest");
  const directories = new Map(
    Object.entries(points).map(([taskId, concurrency]) => {
      text(taskId, "point taskId");
      return [measurementDirectory(concurrency), { taskId, concurrency, directory: measurementDirectory(concurrency) }] as const;
    }),
  );
  if (directories.size !== Object.keys(points).length) throw new TypeError("Measurement points map to duplicate directories");
  const provided = new Map<string, { path: string; status: Record<string, MetricStatus>; contents: string | null }>();
  for (const file of files) {
    const path = safeCategory(file.path);
    if (provided.has(path)) throw new TypeError(`Duplicate metric category file: ${path}`);
    const status = statusMap(file.status, `${path}.status`);
    for (const directory of directories.keys())
      if (!Object.hasOwn(status, directory)) throw new TypeError(`${path}.status is missing ${directory}`);
    provided.set(path, { ...file, path, status });
  }
  const names = [...new Set([...requestedMetrics.map(safeCategory), ...provided.keys()])].sort();
  const indexFiles: Record<string, MetricsIndexFile> = {};
  for (const name of names) {
    const file = provided.get(name);
    if (!file) {
      indexFiles[name] = {
        path: null,
        sha256: null,
        sizeBytes: null,
        status: Object.fromEntries([...directories.keys()].map(directory => [directory, "unavailable"])),
      };
      continue;
    }
    indexFiles[name] = file.contents === null
      ? { path: null, sha256: null, sizeBytes: null, status: file.status }
      : {
          path: name + ".json",
          sha256: sha256(file.contents),
          sizeBytes: Buffer.byteLength(file.contents),
          status: file.status,
        };
  }
  const coverage: MetricsCoverage = { total: directories.size, measured: 0, partial: 0, unavailable: 0, disabled: 0 };
  const primary = provided.get("service/requests");
  for (const directory of directories.keys()) {
    const status = primary?.status[directory] ?? "unavailable";
    coverage[status]++;
  }
  return {
    schemaVersion: 2,
    snapshotDigest: snapshot,
    points: [...directories.values()],
    coverage,
    files: indexFiles,
  };
}

function validateV1(value: JsonObject, snapshotDigest: string): MetricsIndexV1 {
  const files = record(value.files, "metrics index files");
  const result: MetricsIndexV1 = {
    schemaVersion: 1,
    snapshotDigest: digest(value.snapshotDigest, "metrics index snapshotDigest"),
    files: {},
  };
  if (result.snapshotDigest !== snapshotDigest) throw new TypeError("Metrics index snapshotDigest mismatch");
  for (const [name, raw] of Object.entries(files)) {
    safeCategory(name);
    const file = record(raw, `metrics index ${name}`);
    const path = file.path === null ? null : text(file.path, `metrics index ${name}.path`);
    if (path !== null && path !== name + ".json") throw new TypeError(`metrics index ${name}.path is not canonical`);
    result.files[name] = {
      path,
      ...(file.status === undefined ? {} : { status: statusMap(file.status, `metrics index ${name}.status`) }),
    };
  }
  return result;
}

function validateV2(value: JsonObject, snapshotDigest: string): MetricsIndexV2 {
  if (!Array.isArray(value.points)) throw new TypeError("metrics index points must be an array");
  const indexedPoints: MetricsIndexPoint[] = value.points.map((raw, index) => {
    const point = record(raw, `metrics index points[${index}]`);
    const concurrency = point.concurrency;
    if (concurrency !== null && (!Number.isSafeInteger(concurrency) || Number(concurrency) < 1))
      throw new TypeError(`metrics index points[${index}].concurrency is invalid`);
    const taskId = text(point.taskId, `metrics index points[${index}].taskId`);
    const expectedDirectory = measurementDirectory(concurrency as number | null);
    if (point.directory !== expectedDirectory)
      throw new TypeError(`metrics index points[${index}].directory must be ${expectedDirectory}`);
    return { taskId, concurrency: concurrency as number | null, directory: expectedDirectory };
  });
  if (new Set(indexedPoints.map(point => point.taskId)).size !== indexedPoints.length)
    throw new TypeError("metrics index contains duplicate task IDs");
  if (new Set(indexedPoints.map(point => point.directory)).size !== indexedPoints.length)
    throw new TypeError("metrics index contains duplicate directories");
  const rawCoverage = record(value.coverage, "metrics index coverage");
  const coverage = Object.fromEntries(
    ["total", "measured", "partial", "unavailable", "disabled"].map(status => {
      const count = rawCoverage[status];
      if (!Number.isSafeInteger(count) || Number(count) < 0) throw new TypeError(`metrics index coverage.${status} is invalid`);
      return [status, count as number];
    }),
  ) as MetricsCoverage;
  if (coverage.total !== indexedPoints.length ||
      coverage.total !== coverage.measured + coverage.partial + coverage.unavailable + coverage.disabled)
    throw new TypeError("metrics index coverage is inconsistent");
  const rawFiles = record(value.files, "metrics index files");
  const files: Record<string, MetricsIndexFile> = {};
  for (const [name, raw] of Object.entries(rawFiles)) {
    safeCategory(name);
    const file = record(raw, `metrics index ${name}`);
    const path = file.path === null ? null : text(file.path, `metrics index ${name}.path`);
    if (path !== null && path !== name + ".json") throw new TypeError(`metrics index ${name}.path is not canonical`);
    const fileDigest = file.sha256 === null ? null : digest(file.sha256, `metrics index ${name}.sha256`);
    const sizeBytes = file.sizeBytes;
    if ((path === null) !== (fileDigest === null) || (path === null) !== (sizeBytes === null))
      throw new TypeError(`metrics index ${name} digest/path fields disagree`);
    if (sizeBytes !== null && (!Number.isSafeInteger(sizeBytes) || Number(sizeBytes) < 0))
      throw new TypeError(`metrics index ${name}.sizeBytes is invalid`);
    const status = statusMap(file.status, `metrics index ${name}.status`);
    for (const point of indexedPoints)
      if (!Object.hasOwn(status, point.directory)) throw new TypeError(`metrics index ${name}.status is missing ${point.directory}`);
    files[name] = { path, sha256: fileDigest, sizeBytes: sizeBytes as number | null, status };
  }
  return {
    schemaVersion: 2,
    snapshotDigest: digest(value.snapshotDigest, "metrics index snapshotDigest"),
    points: indexedPoints,
    coverage,
    files,
  };
}

function validateDocument(
  document: JsonObject,
  name: string,
  file: MetricsIndexFile,
  points: MetricsIndexPoint[],
  snapshotDigest: string,
): void {
  if (document.schemaVersion !== 1 || document.snapshotDigest !== snapshotDigest)
    throw new TypeError(`Metric category ${name} has an invalid envelope`);
  if (!Array.isArray(document.points)) throw new TypeError(`Metric category ${name} points must be an array`);
  const byConcurrency = new Map<number, JsonObject>();
  for (const raw of document.points) {
    const point = record(raw, `Metric category ${name} point`);
    if (!Number.isSafeInteger(point.concurrency) || Number(point.concurrency) < 1)
      throw new TypeError(`Metric category ${name} point concurrency is invalid`);
    const concurrency = Number(point.concurrency);
    if (byConcurrency.has(concurrency)) throw new TypeError(`Metric category ${name} contains duplicate concurrency points`);
    byConcurrency.set(concurrency, point);
  }
  for (const point of points) {
    const status = file.status[point.directory]!;
    if (point.concurrency === null) {
      if (status === "measured" || status === "partial")
        throw new TypeError(`Metric category ${name} cannot measure a configured-only point`);
      continue;
    }
    const documentPoint = byConcurrency.get(point.concurrency);
    if (status === "disabled") continue;
    if (!documentPoint) throw new TypeError(`Metric category ${name} is missing point ${point.directory}`);
    if (status === "unavailable" && (typeof documentPoint.reason !== "string" || !documentPoint.reason.trim()))
      throw new TypeError(`Metric category ${name} point ${point.directory} needs an unavailable reason`);
    if ((status === "measured" || status === "partial") && documentPoint.status !== status)
      throw new TypeError(`Metric category ${name} point ${point.directory} status disagrees with the index`);
  }
}

async function readDocument(runDirectory: string, name: string, file: MetricsIndexFile, snapshotDigest: string): Promise<JsonObject | null> {
  if (file.path === null) return null;
  const target = await checkedPath(runDirectory, join("metrics", file.path));
  const contents = await readFile(target);
  if (contents.byteLength !== file.sizeBytes || sha256(contents.toString("utf8")) !== file.sha256)
    throw new TypeError(`Metric category ${name} failed its size or SHA-256 check`);
  let value: unknown;
  try {
    value = JSON.parse(contents.toString("utf8"));
  } catch (error) {
    throw new TypeError(`Metric category ${name} is not valid JSON`, { cause: error });
  }
  return record(value, `Metric category ${name}`);
}

export async function readMetricsIndex(runDirectory: string, expectedSnapshotDigest?: string): Promise<MetricsIndex> {
  const target = await checkedPath(runDirectory, "metrics/index.json");
  let value: JsonObject;
  try {
    value = record(JSON.parse(await readFile(target, "utf8")), "metrics index");
  } catch (error) {
    if (error instanceof TypeError) throw error;
    throw new TypeError("metrics index is not valid JSON", { cause: error });
  }
  let index: MetricsIndex;
  if (value.schemaVersion === 2) index = validateV2(value, expectedSnapshotDigest ?? text(value.snapshotDigest, "metrics index snapshotDigest"));
  else if (value.schemaVersion === 1) index = validateV1(value, expectedSnapshotDigest ?? text(value.snapshotDigest, "metrics index snapshotDigest"));
  else throw new TypeError(`Unsupported metrics index schemaVersion: ${String(value.schemaVersion)}`);
  if (index.schemaVersion !== 2) return index;
  for (const [name, file] of Object.entries(index.files) as [string, MetricsIndexFile][]) {
    if (file.path === null) continue;
    const document = await readDocument(runDirectory, name, file, index.snapshotDigest);
    validateDocument(document!, name, file, index.points, index.snapshotDigest);
  }
  return index;
}

export async function readMetricsCategory(
  runDirectory: string,
  name: string,
  expectedSnapshotDigest?: string,
): Promise<{ index: MetricsIndex; document: JsonValue | null }> {
  safeCategory(name);
  const index = await readMetricsIndex(runDirectory, expectedSnapshotDigest);
  let document: JsonValue | null;
  if (index.schemaVersion === 2) {
    const file = index.files[name];
    if (!file) throw new TypeError(`Metrics index has no ${name} category`);
    document = await readDocument(runDirectory, name, file, index.snapshotDigest);
  } else {
    const file = index.files[name];
    if (!file) throw new TypeError(`Metrics index has no ${name} category`);
    if (file.path === null) return { index, document: null };
    const target = await checkedPath(runDirectory, join("metrics", file.path));
    try {
      document = record(JSON.parse(await readFile(target, "utf8")), `Metric category ${name}`);
    } catch (error) {
      if (error instanceof TypeError) throw error;
      throw new TypeError(`Metric category ${name} is not valid JSON`, { cause: error });
    }
    if (document.snapshotDigest !== index.snapshotDigest)
      throw new TypeError(`Metric category ${name} snapshotDigest mismatch`);
  }
  return { index, document };
}
