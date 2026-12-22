import type { EnvironmentSpec, TransferSpec } from "../../../core/contracts/environment.js";
import type { JsonValue, TaskAttachment } from "../../../core/contracts/task.js";

/** Harness-specific ceilings. Omission keeps the task declaration. */
export type PhaseTimeoutOverrides = { solveTimeoutSeconds?: number; verifyTimeoutSeconds?: number };

export type PublicTask = {
  id: string;
  prompt: string;
  attachments?: TaskAttachment[];
  skillsDirectories?: string[];
  mcpServers?: { name: string; transport: "sse" | "http"; url: string }[];
  /** Public structured input; never carries verifier-private material. */
  payload?: JsonValue;
};

export type PatchHeads = { beforeSolve: string; atCapture: string };

export type PreparedTask = {
  id: string;
  /** Ordered phases sharing one solve environment; private plans never reach the Solver. */
  steps?: PreparedStep[];
  input: PublicTask;
  verification: JsonValue;
  /** Node-local dependency receipt; never included in PublicTask. */
  verificationRuntime?: JsonValue;
  solveEnv: EnvironmentSpec;
  /** Independent grading may require an environment without transferring files. */
  verifyEnv: EnvironmentSpec | null;
  /** Capture before diagnostic grading and replay only this diff in verifyEnv. */
  patchGrading?: true;
  replay?: { runId: string; attemptId: string; sha256: string; root: string; path: string; initial: number | null; heads?: PatchHeads };
  transfer: TransferSpec | null;
  /** Snapshot declared deliverables without restoring into another environment. */
  artifactCollection?: Extract<TransferSpec, { kind: "artifacts" }>;
  /** Inventory files under <name>/outputs. By default they are copied from the workspace. A solver source writes there directly. */
  artifactDirectory?: { name: string; requiredFiles: string[]; source?: "solver" };
  /** The benchmark controls verification isolation when this field is omitted. */
  verificationMode?: "none" | "shared" | "separate";
  verificationNetwork?: NonNullable<EnvironmentSpec["network"]>;
  /** Trusted task-declared collection, after the solver stops and before export. */
  collect?: { executable: string; args: string[]; timeoutSeconds: number; cwd: string; env: Record<string, string>; service?: string }[];
  /** Environment preparation bases, multiplied by min(node preparation concurrency, 10). */
  preparationTimeoutSeconds?: { solve?: number; verify?: number };
  /** Optional execution-stage ceilings; the task deadline still applies. */
  phaseTimeoutSeconds?: { solve?: number; verify?: number };
};

export type PreparedStep = {
  name: string;
  task: PreparedTask;
  minReward?: number | Record<string, number>;
  /** Public files uploaded only when this step starts. */
  workdirFiles?: string;
  setupScript?: boolean;
};
