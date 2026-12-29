import { join } from "node:path";
import { JiuwenswarmSolver } from "../../src/domains/harness/solvers/jiuwenswarm.js";

export const fixtureBundle = join(import.meta.dirname, "harness-resources", "jiuwenswarm");
export const HARNESS = { name: "jiuwenswarm", versionRange: "*", actualVersion: "0.2.13" };

export class FixtureSolver extends JiuwenswarmSolver {
  protected override version = HARNESS.actualVersion;
}

export const timeoutCases = [
  { timeoutSeconds: undefined, remaining: 28_800_000, expected: 28_800 },
  { timeoutSeconds: 1200, remaining: 28_800_000, expected: 1200 },
  { timeoutSeconds: 1200, remaining: 31_500, expected: 32 },
];

export function expectedRun(timeoutSeconds: number) {
  return {
    schema_version: "0.1",
    type: "run",
    input: "hello",
    workspace: { cwd: "/workspace" },
    timeout_seconds: timeoutSeconds,
  };
}
