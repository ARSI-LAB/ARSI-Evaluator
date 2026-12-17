import { classifyError } from "../errors/classify.js";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { buildFileManifest, checkedPath, evidencePath } from "../artifacts/artifacts.js";
import { readTrajectoryPrefix } from "../artifacts/trajectory-recovery.js";
import type { EvidenceDescription, ExecutionFacts } from "../contracts/result.js";
import type { ProtocolContext } from "../contracts/protocol.js";

export function attemptEvidence(
  root: string, signal: AbortSignal, secrets: readonly string[], facts: ExecutionFacts,
  track: <T>(work: Promise<T>) => Promise<T>,
  incomplete: import("../contracts/protocol.js").EvaluationProtocol["incompleteEvidence"],
) {
  const claimed = new Set<string>();
  const required = new Set<string>();
  const artifacts = new Set<string>();
  const entries = new Map<string, EvidenceDescription>();
  const directories = new Map<string, EvidenceDescription>();
  const trajectories = new Map<string, string>();
  const evidence: Omit<ProtocolContext["evidence"], "seal" | "checkpoint" | "retain" | "account"> = {
    require(...names) {
      signal.throwIfAborted();
      for (const name of names) required.add(evidencePath(name));
    },
    artifacts(prefix) {
      signal.throwIfAborted();
      artifacts.add(evidencePath(prefix) + "/");
      if (!directories.has(prefix)) evidence.register(prefix, { kind: "artifact" }, true);
    },
    register(path, description, directory = false) {
      signal.throwIfAborted();
      const name = evidencePath(path);
      const target = directory ? directories : entries;
      if (Object.keys(description).some(key => !["kind", "group", "stage", "format", "required", "primary", "sessionPath"].includes(key)) ||
          (description.group !== undefined && (typeof description.group !== "string" || !/^[a-z][a-z0-9-]*$/u.test(description.group))) ||
          typeof description.kind !== "string" || !/^[a-z][a-z0-9-]*$/u.test(description.kind) ||
          [description.stage, description.format].some(value => value !== undefined && (typeof value !== "string" || !value.trim())) ||
          [description.primary, description.required].some(value => value !== undefined && typeof value !== "boolean") ||
          entries.has(name) || directories.has(name))
        throw new TypeError("Invalid or duplicate evidence registration: " + name);
      if (description.sessionPath !== undefined) evidencePath(description.sessionPath);
      target.set(name, structuredClone(description));
      if (description.required && !directory) required.add(name);
    },
    trajectory(path, sessionPath, options = {}) {
      if (trajectories.has(path)) {
        if (trajectories.get(path) !== sessionPath) throw new TypeError("Conflicting session path");
        return;
      }
      const required = options.required ?? true;
      evidence.register(path, { kind: "trajectory", format: "atif", sessionPath, ...options, required });
      evidence.register(sessionPath, { kind: "session", format: "jsonl", ...options, required });
      if (required) trajectories.set(path, sessionPath);
    },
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

  async function collect(directory: string) {
    const start = performance.now();
    const files = await buildFileManifest(directory, [...required]);
    const present = new Set(files.files.map(f => f.path));
    const prefixes = [...directories].sort(([a], [b]) => b.length - a.length);
    for (const [name, description] of prefixes) {
      if (description.required && ![...files.files, ...files.missing].some(file =>
        file.path === name || file.path.startsWith(name + "/"))) {
        files.missing.push({ path: name, reason: "No evidence collected in required directory", ...description });
      }
    }
    for (const file of [...files.files, ...files.missing]) {
      const description = entries.get(file.path) ?? prefixes.find(([dir]) => file.path.startsWith(dir + "/"))?.[1];
      if (description) Object.assign(file, description);
      if (required.has(file.path)) file.required = true;
      if (file.kind === "trajectory" && file.primary && present.has(file.path)) facts.trajectory = file.path;
    }
    const states = await Promise.all([...trajectories].map(async ([path, session]) => {
      if (!present.has(path)) return "missing";
      if (!present.has(session)) return "partial";
      const trajectory = await readTrajectoryPrefix(directory, facts.key, path);
      return trajectory.state === "complete" ? "complete" : "partial";
    }));
    const groups = facts.collection.groups;
    const observe = (name: string, state: string) => {
      if (!Object.hasOwn(groups, name)) groups[name] = { status: "not-produced", expected: 0, collected: 0, missing: 0, incomplete: 0 };
      const group = groups[name]!;
      group.expected++;
      if (state === "missing") group.missing++;
      else if (state === "partial") group.incomplete++;
      else group.collected++;
      group.status = group.missing === group.expected ? "missing" : group.collected === group.expected ? "complete" : "partial";
    };
    for (const state of states) observe("execution-trace", state);
    for (const file of [...files.files, ...files.missing]) {
      if (file.kind === "trajectory" || file.kind === "session") continue;
      const product = file.kind === "artifact" || [...artifacts].some(prefix => file.path.startsWith(prefix));
      const group = file.group ?? (product ? "work-products" : file.kind ??
        (file.required || claimed.has(file.path.toLowerCase()) ? "work-products" : null));
      if (group) observe(group, present.has(file.path) ? "complete" : "missing");
    }
    const values = Object.values(groups);
    facts.collection.status = !values.length ? "not-produced" : values.every(g => g.status === "complete") ? "complete"
      : values.every(g => g.status === "missing") ? "missing" : "partial";
    if (files.missing.length || states.some(state => state !== "complete")) {
      if (incomplete?.(structuredClone(facts), structuredClone(files.missing)) === "warning") {
        (facts.warnings ??= []).push({ phase: "collect", code: "ARTIFACT_COLLECTION_INCOMPLETE",
          message: "Execution ended with incomplete evidence" });
      } else {
        facts.errors.push(classifyError(new Error("Unit evidence is missing or partial"), {
          phase: "collect", fallbackCode: "ARTIFACT_COLLECTION_INCOMPLETE",
        }));
      }
    }
    facts.phaseDurationMs.collect = (facts.phaseDurationMs.collect ?? 0) + performance.now() - start;
    return files;
  }
  return { evidence, collect };
}
