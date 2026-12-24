import { createHash } from "node:crypto";
import { mkdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import type { EnvironmentSession } from "../../../core/contracts/environment.js";
import type { ProtocolContext } from "../../../core/contracts/protocol.js";
import { readProcess } from "../../../infrastructure/process/output.js";
import { assertVerifyResult, type VerifyResult } from "../../shared/verdict.js";
import type { PatchHeads, PreparedTask } from "../contracts/task.js";
import { isHarnessBenchmark } from "../contracts.js";
import type { StepContext } from "./run-attempt-step.js";

const patchFile = "artifacts/model.patch";

async function command(session: EnvironmentSession, script: string, signal: AbortSignal) {
  return readProcess(await session.start({
    executable: "bash", args: ["-c", script], cwd: session.workdir, env: {}, input: null,
  }, signal), signal, 32 * 1024 * 1024);
}

export function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function savePatch(host: ProtocolContext, bytes: Buffer, heads?: PatchHeads) {
  host.evidence.register(patchFile, { kind: "model-patch", format: "diff", required: true });
  await host.evidence.write(patchFile, bytes);
  const path = join(host.paths.root, patchFile);
  const sha256 = digest(bytes);
  if (digest(await readFile(path, { signal: host.signal })) !== sha256)
    throw new Error("Patch changed while sealing the evidence");
  if (/^Binary files .+ differ\r?$/m.test(bytes.toString("latin1"))) {
    host.warn({ phase: "execute", stage: "collect", code: "PATCH_BINARY_DIFF",
      message: "Git reported a binary difference without file contents. Clean replay cannot reproduce it." });
  }
  if (heads && heads.beforeSolve !== heads.atCapture) {
    host.warn({ phase: "execute", stage: "collect", code: "PATCH_HEAD_CHANGED",
      message: `Git HEAD changed from ${heads.beforeSolve} to ${heads.atCapture}. ` +
        (bytes.length ? "Only changes after the final HEAD are replayed." : "The patch is empty. Committed changes are excluded from replay.") });
  }
  return { path, sha256, size: bytes.length, ...(heads && { heads }) };
}

export function parseHead(value: unknown): string {
  if (typeof value !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value)) throw new Error("Invalid Git HEAD");
  return value;
}

export async function readWorkspaceHead(session: EnvironmentSession, signal: AbortSignal) {
  const result = await command(session, "git rev-parse --verify HEAD", signal);
  if (result.code !== 0 || result.signal) throw new Error("Could not read the workspace HEAD");
  return parseHead(result.stdout.trim());
}

async function capturePatch(session: EnvironmentSession, signal: AbortSignal) {
  // Match the locked agents' diff against current HEAD, including new files.
  // Use a temporary index so the diagnostic run sees the original index.
  const result = await command(session, [
    "set -eo pipefail", "idx=$(mktemp -d)", "trap 'rm -f -- \"$idx/index\" \"$idx/index.lock\"; rmdir -- \"$idx\"' EXIT",
    'head=$(git rev-parse --verify HEAD)', 'echo "$head"', 'export GIT_INDEX_FILE="$idx/index"',
    'git read-tree "$head"', "git add -A", 'LC_ALL=C git diff --cached "$head" | base64',
  ].join("\n"), signal);
  if (result.code !== 0 || result.signal) throw new Error("Could not capture the workspace diff");
  const firstLine = result.stdout.indexOf("\n");
  if (firstLine < 0) throw new Error("Missing patch HEAD");
  return { atCapture: parseHead(result.stdout.slice(0, firstLine).trim()), bytes: Buffer.from(result.stdout.slice(firstLine + 1), "base64") };
}

export async function replayPatch(host: ProtocolContext, task: PreparedTask, session: EnvironmentSession,
  patch: Awaited<ReturnType<typeof savePatch>>, initial: number | null, signal: AbortSignal): Promise<VerifyResult> {
  const active = AbortSignal.any([signal, AbortSignal.timeout(300_000)]);
  const application: { method: string; code: number }[] = [];
  let applyCode = 0;
  if (patch.size) {
    await session.upload(patch.path, "/environment/model.patch", active);
    const logs: string[] = [];
    for (const [method, script] of [
      ["git", "git apply --verbose /environment/model.patch"],
      ["three-way", "git apply --3way /environment/model.patch"],
      ["patch", "patch --fuzz=3 -p1 -i /environment/model.patch"],
    ] as const) {
      const result = await command(session, script, active);
      if (result.signal || result.code === null) throw new Error("Patch application was interrupted");
      applyCode = result.code;
      application.push({ method, code: applyCode });
      logs.push(method + " exit=" + applyCode, (result.stdout + result.stderr).slice(-6000));
      if (applyCode === 0) break;
    }
    await host.evidence.write("verifier/apply.log", host.redactText(logs.join("\n")));
  }
  // The reference replay grades even an empty or partially applied diff.
  const replay = { initial, sha256: patch.sha256, size: patch.size, ...(patch.heads && { heads: patch.heads }), applyCode, application };
  await host.evidence.write("verifier/replay.json", JSON.stringify(replay));
  const benchmark = host.benchmark;
  if (!isHarnessBenchmark(benchmark) || !benchmark.verifyPatch)
    throw new Error("Missing patch verification");
  const verdict: VerifyResult = await benchmark.verifyPatch(task, session, signal);
  assertVerifyResult(verdict);
  if (verdict.score !== 0 && verdict.score !== 1) throw new Error("Expected a binary patch reward");
  return { ...verdict, details: { verification: verdict.details, replay } };
}

export async function gradeWorkspace(task: PreparedTask, context: StepContext, beforeSolve: string) {
  const { resources, stage, host, record, paths, prepareEnvironment, taskSignal, benchmark } = context;
  const verifyEnv = task.verifyEnv;
  if (!verifyEnv || !benchmark.verifyPatch) throw new Error("Independent patch grading is unavailable");
  const session = resources.solveEnvironment;
  const patch = await stage("collect", async signal => {
    const { atCapture, bytes } = await capturePatch(session, signal);
    return savePatch(host, bytes, { beforeSolve, atCapture });
  });
  let initial: number | null = null;
  try {
    const diagnostic = await stage("verify", signal => benchmark.verify(task, record.solve!, session, signal));
    if (diagnostic.score !== 0 && diagnostic.score !== 1) throw new Error("Expected a binary initial reward");
    initial = diagnostic.score;
  } catch (error) {
    taskSignal.throwIfAborted();
    host.warn({ phase: "execute", stage: "verify", code: "VERIFY_EXEC_FAILED",
      message: host.redactText("Diagnostic verification failed: " + String(error)) });
  }
  // Keep a diagnostic even when starting the clean verifier fails.
  const diagnostic = { initial, sha256: patch.sha256, size: patch.size, ...(patch.heads && { heads: patch.heads }) };
  record.verdict = { passed: null, details: { replay: diagnostic } };
  await stage("cleanup", signal => resources.releaseSolveEnvironment(signal));
  // Docker mounts the same host validation directory for each session.
  // Move it after releasing the first writer and before mounting a clean one.
  host.evidence.register("initial", { kind: "verification", stage: "initial" }, true);
  await rename(paths.validation, join(paths.root, "initial"));
  await mkdir(paths.validation);
  host.evidence.register("initial/score.json", { kind: "initial-score", format: "json" });
  await host.evidence.write("initial/score.json", JSON.stringify(diagnostic));
  const fresh = await prepareEnvironment("verify", task, signal =>
    stage("environment", (active, activity) => resources.openVerification(verifyEnv, active, activity), signal));
  record.verdict = await stage("verify", signal => replayPatch(host, task, fresh, patch, initial, signal));
}
