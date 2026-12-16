import { classifyError } from "../errors/classify.js";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { buildFileManifest, checkedPath, evidencePath } from "../artifacts/artifacts.js";
import { readTrajectoryPrefix } from "../artifacts/trajectory-recovery.js";
import { TRAJECTORY_EVIDENCE_PATH, type ExecutionFacts } from "../contracts/result.js";
import type { ProtocolContext } from "../contracts/protocol.js";

export function attemptEvidence(
  root: string, signal: AbortSignal, secrets: readonly string[], facts: ExecutionFacts,
  track: <T>(work: Promise<T>) => Promise<T>,
) {
  const claimed = new Set<string>();
  const required = new Set<string>();
  const artifacts = new Set<string>();
  const trajectories = new Set<string>();
  const evidence: Omit<ProtocolContext["evidence"], "retain"> = {
    require(...names) {
      signal.throwIfAborted();
      for (const name of names) required.add(evidencePath(name));
    },
    artifacts(prefix) {
      signal.throwIfAborted();
      artifacts.add(evidencePath(prefix) + "/");
    },
    trajectory(prefix) {
      signal.throwIfAborted();
      const dir = prefix === undefined ? "" : evidencePath(prefix) + "/";
      trajectories.add(dir);
      evidence.require(dir + TRAJECTORY_EVIDENCE_PATH, dir + "agent/session.jsonl");
    },
    account(value) { signal.throwIfAborted(); facts.accounting = structuredClone(value); },
    write(name, data) {
      signal.throwIfAborted();
      const relative = evidencePath(name);
      const parts = relative.split("/");
      if (parts.some(p => !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/u.test(p) || p.endsWith(".") ||
          /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/iu.test(p)) ||
          /^(allocation|result|files)\.json$/iu.test(parts[0] ?? "") || claimed.has(relative.toLowerCase()))
        throw new TypeError("Unsafe or duplicate evidence path");
      claimed.add(relative.toLowerCase());
      const bytes = Buffer.from(data);
      if (secrets.some(s => s && bytes.includes(s))) throw new Error("Credential in protocol evidence");
      return track((async () => {
        let directory = root;
        for (let i = 1; i < parts.length; i++) {
          signal.throwIfAborted();
          await mkdir(join(directory, parts[i - 1]!)).catch(error => {
            if (error.code !== "EEXIST") throw error;
          });
          directory = await checkedPath(root, parts.slice(0, i).join("/"));
        }
        signal.throwIfAborted();
        await writeFile(join(directory, parts.at(-1)!), bytes, { flag: "wx", signal });
      })());
    },
  };

  async function collect() {
    const start = performance.now();
    const files = await buildFileManifest(root, [...required]);
    const present = new Set(files.files.map(f => f.path));
    if (present.has(TRAJECTORY_EVIDENCE_PATH)) facts.trajectory = TRAJECTORY_EVIDENCE_PATH;
    const states = await Promise.all([...trajectories].map(async prefix => {
      if (!present.has(prefix + TRAJECTORY_EVIDENCE_PATH)) return "missing";
      if (!present.has(prefix + "agent/session.jsonl")) return "partial";
      const trajectory = await readTrajectoryPrefix(join(root, prefix), facts.key);
      return trajectory.state === "complete" ? "complete" : "partial";
    }));
    facts.collection.trajectory = !states.length ? "not-produced" : states.every(s => s === "complete") ? "complete"
      : states.every(s => s === "missing") ? "missing" : "partial";
    const isArtifact = ({ path }: { path: string }) =>
      artifacts.size ? [...artifacts].some(prefix => path.startsWith(prefix)) : claimed.has(path.toLowerCase());
    const has = files.files.some(isArtifact);
    facts.collection.artifacts = files.missing.some(isArtifact) ? has ? "partial" : "missing" : has ? "complete" : "not-produced";
    if (files.missing.length || states.some(state => state !== "complete")) {
      const interrupted = facts.errors.some(error => error.code === "NETWORK_FAILURE") &&
        files.missing.every(file => [TRAJECTORY_EVIDENCE_PATH, "agent/session.jsonl"].includes(file.path));
      if (interrupted || (!files.missing.length && (facts.executionStatus === "timed-out" ||
          facts.errors.some(error => error.code.endsWith("_TIMEOUT"))))) {
        (facts.warnings ??= []).push({ phase: "collect", code: "ARTIFACT_COLLECTION_INCOMPLETE",
          message: "Execution ended before trajectory completion" });
      } else {
        facts.errors.push(classifyError(new Error("Task evidence is missing or partial"), {
          phase: "collect", fallbackCode: "ARTIFACT_COLLECTION_INCOMPLETE",
        }));
      }
    }
    facts.phaseDurationMs.collect = (facts.phaseDurationMs.collect ?? 0) + performance.now() - start;
    return files;
  }
  return { evidence, collect };
}
