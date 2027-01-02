import { VerificationError } from "../../../core/errors/verification-error.js";
import { expectRecord } from "../../../core/validation/input.js";
import type { VerificationEvidence } from "../contracts/verifier.js";

function inspectReport(text: string) {
  try {
    const results = expectRecord(expectRecord(JSON.parse(text), "ctrf").results, "results");
    const summary = expectRecord(results.summary, "summary");
    if (!Array.isArray(results.tests) || !results.tests.length || results.tests.length !== summary.tests) return;
    const tests = results.tests.map(t => expectRecord(t, "test"));
    const passed = tests.filter(t => t.status === "passed").length;
    const failed = tests.filter(t => t.status === "failed").length;
    const skipped = tests.filter(t => t.status === "skipped").length;
    if (passed !== summary.passed || failed !== summary.failed || passed + failed + skipped !== tests.length ||
      (summary.skipped !== undefined && skipped !== summary.skipped) || !passed && !failed) return;
    const phases = { setup: 0, call: 0, teardown: 0, unknown: 0 };
    for (const test of tests) {
      if (test.status !== "failed") continue;
      // pytest CTRF exporters can encode the phase in a structured field or
      // a fixed message. Do not infer it from arbitrary submission tracebacks.
      const phase = test.phase ?? test.when ?? (typeof test.message === "string"
        ? /^The test failed in the (setup|call|teardown) phase\b/u.exec(test.message)?.[1] : undefined);
      if (phase === "setup" || phase === "call" || phase === "teardown") phases[phase]++;
      else phases.unknown++;
    }
    return { passed, failed, skipped, phases };
  } catch {
    return;
  }
}

// Test output belongs to an untrusted workspace. Diagnostics alone can only
// request review. Only a declared, missing proof can invalidate a numeric score.
export function assessVerification(rewards: Record<string, number>, format: string, exitCode: number | null,
  report: string, diagnostic: string, required: boolean): VerificationEvidence {
  const summary = inspectReport(report);
  const details = { format, exitCode, scoreFile: "verifier/reward." + format, scoring: "task-native",
    report: summary ?? null, required };
  if (!summary && required)
    throw Object.assign(new VerificationError("Required CTRF execution evidence is missing or incomplete",
      { rewards, evidence: { ...details, validity: "incomplete" } }), { code: "VERIFIER_RESULT_INCOMPLETE" });
  const ambiguous = /ERROR at setup|errors? during collection|couldn't find cache|error downloading|failed to fetch|connection refused|fatal: unable to access|not found|No such file|ModuleNotFoundError|FileNotFoundError|HTTP (?:Error )?403|timed? ?out|timeout|command not found/iu;
  const reviewReasons: string[] = [];
  if (!summary) reviewReasons.push("report-unavailable");
  if (exitCode !== 0) reviewReasons.push("script-exit");
  if (summary?.skipped) reviewReasons.push("skipped");
  if (summary?.phases.setup) reviewReasons.push("setup");
  if (summary?.phases.teardown) reviewReasons.push("teardown");
  if (/\b(?:errors? during collection|ERROR collecting)\b/iu.test(diagnostic)) reviewReasons.push("collection");
  if (summary?.failed && (ambiguous.test(diagnostic) || ambiguous.test(report))) reviewReasons.push("diagnostic");
  if (summary && rewards.reward === 0 && !summary.failed) reviewReasons.push("zero-without-failure");
  return { rewards, details: { ...details, reviewReasons, validity: reviewReasons.length ? "review" : "verified" } };
}
