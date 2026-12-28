import { createHash } from "node:crypto";
import { localId, record } from "./safety.js";

export type ToolStats = { name: string; calls: number; completed: number; failures: number; repeated: number;
  recovered: number; timed: number; durationMs: number; maxMs: number; missing: number; unknown: number };
type Location = { stepId: number; callId?: string; benchmarkStep?: string };
type ToolCall = Location & { name: string; status: "failed" | "succeeded" | "missing" | "unknown"; durationMs?: number };
type Row = Record<string, unknown>;
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter(record) : [];

export function emptyToolStats(name: string): ToolStats {
  return { name, calls: 0, completed: 0, failures: 0, repeated: 0, recovered: 0, timed: 0, durationMs: 0, maxMs: 0,
    missing: 0, unknown: 0 };
}

export function toolStatus(extra: unknown): ToolCall["status"] {
  if (!record(extra)) return "unknown";
  if (extra.isError === true || extra.is_error === true || ["error", "failed", "cancelled"].includes(String(extra.status))
    || typeof extra.exitCode === "number" && extra.exitCode !== 0) return "failed";
  if (extra.isError === false || extra.is_error === false || ["ok", "success", "completed", "succeeded"].includes(String(extra.status)))
    return "succeeded";
  return "unknown";
}

const modifications = new Set(["write", "edit", "write_file", "edit_file", "apply_patch", "Write", "Edit", "MultiEdit"]);
const tests = new Set(["run_tests", "run_test", "test_runner", "runTests", "run_unit_tests"]);
const shells = new Set(["bash", "shell", "powershell", "exec_command", "run_shell_command"]);

/** A call and its observation share an ATIF owner. Never join across trajectories, evaluation steps or ambiguous IDs. */
export function analyzeHarnessTools(steps: unknown) {
  const groups = new Map<string, ToolStats>();
  const failed = new Set<string>();
  const seen = new Set<string>();
  const calls: ToolCall[] = [];
  const shellTestHints: Location[] = [];
  let firstModification: ToolCall | null = null, lastTest: ToolCall | null = null;
  let firstTool: ToolCall | null = null;
  let previousScope = "";
  let unmatched = 0, ambiguous = 0, consecutive = 0, longest = 0;
  let afterEdit: "yes" | "unknown" = "unknown";
  let modified = false;
  for (const step of rows(steps)) {
    const extra = record(step.extra) ? step.extra : {};
    const scope = localId(extra.evaluation_step) ? extra.evaluation_step : "";
    if (scope !== previousScope) {
      previousScope = scope;
      failed.clear();
      seen.clear();
      consecutive = 0;
      modified = false;
    }
    const results = rows(record(step.observation) ? step.observation.results : undefined);
    const actions = rows(step.tool_calls);
    const unique = new Map<unknown, Row | null>();
    const ids = new Set<unknown>();
    const duplicate = new Set<unknown>();
    for (const action of actions) {
      if (ids.has(action.tool_call_id)) duplicate.add(action.tool_call_id);
      ids.add(action.tool_call_id);
    }
    for (const result of results) {
      const id = result.source_call_id;
      if (typeof id !== "string" || !ids.has(id) || duplicate.has(id)) { unmatched++; continue; }
      if (unique.has(id)) {
        unmatched += unique.get(id) ? 2 : 1;
        unique.set(id, null);
      } else unique.set(id, result);
    }
    if (actions.length > 1) { ambiguous++; consecutive = 0; }
    const failures = new Set<string>();
    let writes = false;
    let testCount = 0;
    for (const action of actions) {
      const name = localId(action.function_name) ? action.function_name : "unknown";
      const item = groups.get(name) ?? emptyToolStats(name);
      groups.set(name, item);
      item.calls++;
      const fingerprint = createHash("sha256").update(JSON.stringify([action.function_name, action.arguments])).digest("base64");
      if (seen.has(fingerprint)) item.repeated++;
      seen.add(fingerprint);
      const result = unique.get(action.tool_call_id);
      const meta = result?.extra;
      const status = result ? toolStatus(meta) : "missing";
      const call: ToolCall = { name, status, stepId: typeof step.step_id === "number" ? step.step_id : 0,
        ...(scope && { benchmarkStep: scope }), ...(localId(action.tool_call_id) && { callId: action.tool_call_id }) };
      calls.push(call);
      if (calls.length === 1 && actions.length === 1) firstTool = call;
      if (status === "missing") item.missing++;
      else {
        item.completed++;
        if (status === "failed") { item.failures++; failures.add(name); }
        else if (status === "unknown") item.unknown++;
        // Keep the existing Tracer rule: any subsequent result without an error flag.
        if (status !== "failed" && failed.delete(name)) item.recovered++;
      }
      if (record(meta) && meta.timing_source === "runtime") {
        const start = Date.parse(String(meta.started_at)), end = Date.parse(String(meta.ended_at));
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
          call.durationMs = end - start;
          item.timed++;
          item.durationMs += call.durationMs;
          item.maxMs = Math.max(item.maxMs, call.durationMs);
        }
      }
      if (actions.length === 1) {
        consecutive = status === "failed" ? consecutive + 1 : 0;
        longest = Math.max(longest, consecutive);
      }
      if (modifications.has(name) && status === "succeeded") {
        writes = true;
        if (!modified && actions.length === 1) firstModification ??= call;
      }
      if (tests.has(name)) {
        testCount++;
        lastTest = testCount === 1 && (status === "succeeded" || status === "failed") ? call : null;
        if (modified && lastTest) afterEdit = "yes";
      }
      if (shells.has(name) && record(action.arguments)) {
        const command = action.arguments.command ?? action.arguments.cmd;
        if (typeof command === "string" && /\b(?:pytest|unittest|vitest|jest|(?:pnpm|npm|cargo|go)\s+test)\b/u.test(command.slice(0, 4096)))
          shellTestHints.push({ stepId: call.stepId, ...(call.callId && { callId: call.callId }), ...(scope && { benchmarkStep: scope }) });
      }
    }
    for (const name of failures) failed.add(name);
    modified ||= writes;
  }
  return { tools: [...groups.values()], calls, unmatchedResults: unmatched, parallelSteps: ambiguous,
    firstTool, longestObservedFailureStreak: longest, firstModification, testAfterModification: afterEdit,
    lastTest, shellTestHints };
}
