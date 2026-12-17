import { mkdir, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import type { AttemptKey } from "../contracts/result.js";
import { publishTrajectory } from "./trajectory.js";
import { readAtif } from "./read-atif.js";
import { checkedPath } from "./artifacts.js";

export const stepDirectories = ["agent", "verifier", "logs", "artifacts", "collect"];

/** Return whether the published trajectory is complete. The caller decides if one is required. */
export async function identifyStep(root: string, stepPath: string, key: AttemptKey, location = "agent/trajectory.json"): Promise<boolean> {
  const target = join(root, stepPath);
  const doc = await readAtif(target, key, location);
  if (!doc) return false;
  doc.trajectory_id = key.attemptId + "/" + stepPath;
  doc.extra.step_path = stepPath;
  await publishTrajectory(join(target, location), doc);
  return doc.extra.complete;
}

/** Drain writable mounts after a pass without replacing the mount-point directory. */
export async function moveStepEvidence(root: string, phase: string, key: AttemptKey): Promise<boolean> {
  const present = new Set(await readdir(root));
  for (const name of ["driver", "validation", "logs", "artifacts", "collect"]) {
    if (!present.has(name)) continue;
    const source = await checkedPath(root, name);
    const children = await readdir(source);
    if (!children.length) continue;
    await mkdir(join(root, phase), { recursive: true });
    await checkedPath(root, phase);
    const destination = join(root, phase, name);
    await mkdir(destination, { recursive: true });
    await checkedPath(root, phase + "/" + name);
    for (const child of children) await rename(join(source, child), join(destination, child));
  }
  return identifyStep(root, phase, key, "driver/trajectory.json");
}
