import { mkdtemp, mkdir, rm, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AttemptPaths } from "../../../core/contracts/result.js";
import type { WorkflowContext, WorkflowObject } from "../../../core/contracts/workflow.js";
import { workflowValue } from "../../../core/workflow/values.js";
import { collectionPort } from "../../../core/workflow/collections.js";

export const measurementPort = () => ({ ...collectionPort(), protocol: "arsi.measurements/v1" });

/** Each row describes one point; dimensions and tool-native fields stay intact. */
export async function saveMeasurements(points: WorkflowObject[], context: WorkflowContext) {
  const artifact = await context.artifacts.write("measurements.jsonl", points.map(point => JSON.stringify(point) + "\n").join(""),
    { mediaType: "application/x-ndjson", protocol: "arsi.collection-jsonl/v1" });
  return workflowValue({ kind: "collection", count: points.length, artifact });
}

export async function measurementWorkspace<T>(work: (paths: AttemptPaths) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "arsi-measurement-"));
  try {
    const paths = { root, agent: join(root, "agent"), verifier: join(root, "verifier"), artifacts: join(root, "artifacts") };
    await Promise.all([paths.agent, paths.verifier, paths.artifacts].map(path => mkdir(path)));
    return await work(paths);
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 4 }); }
}

/** Archive a tool-owned output tree only. Preserve original relative names in the inventory. */
export async function archiveMeasurements(root: string, context: WorkflowContext, complete = true): Promise<WorkflowObject> {
  const files: [string, import("../../../core/contracts/workflow.js").WorkflowArtifact][] = [];
  async function visit(directory: string, prefix: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name), relative = prefix + entry.name;
      if (entry.isDirectory()) await visit(path, relative + "/");
      else if (entry.isFile()) {
        const name = entry.name.replace(/[^A-Za-z0-9._-]/g, "_");
        files.push([relative, await context.artifacts.write("raw-" + name, await readFile(path), {
          mediaType: "application/octet-stream", protocol: "arsi.measurement-file/v1", complete,
        })]);
      } else throw new Error("Unsupported measurement artifact: " + relative);
    }
  }
  await visit(root, "");
  return Object.fromEntries(files);
}
