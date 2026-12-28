import type { AttemptKey } from "../../../core/contracts/result.js";

/** The Benchmark opts into disclosure field by field, independently of Solver access. */
export type HarnessDisclosure = {
  prompt?: true;
  attachments?: true;
  constraints?: readonly string[];
  scoringId?: string;
  verification?: "harbor" | "checks";
};

export type PublicInputEvidence = {
  benchmarkStep: string | null;
  digest?: string;
  prompt?: string;
  promptSource?: "snapshot" | "result";
  promptDigest?: string;
  truncated?: true;
  redacted?: true;
  attachments?: { kind: "pdf" | "image"; sha256: string; name?: string }[];
  constraints?: Record<string, string | number | boolean>;
};

export type ResourceKind = "skill" | "mcp" | "plugin" | "extension" | "instruction" | "subagent" | "tool";
export type ResourceScope = "user" | "task" | "workspace" | "builtin" | "plugin" | "unknown";
export type ResourceFact = "configured" | "enabled" | "materialized" | "available" | "discovered"
  | "read" | "loaded" | "invoked" | "finished";
export type ResourceEvent = {
  kind: "resource";
  type: ResourceKind;
  scope: ResourceScope;
  name: string;
  fact: ResourceFact;
  status: "yes" | "no" | "error";
  error?: "installation" | "read" | "call";
  version?: { digest: string; granularity: "item" | "collection" };
  /** A local disambiguator, never a host path. */
  instance?: string;
};

export type CompactionEvidence = {
  trigger: "manual" | "threshold" | "overflow";
  status: "completed" | "cancelled" | "error" | "interrupted";
  startedAt?: number;
  durationMs?: number;
  calls?: number;
  tokensBefore?: number;
  estimatedTokensAfter?: number;
  /** Native summary usage can cover several calls. Never allocate it to an assistant message. */
  usage?: { source: "session"; inputTokens: number; outputTokens: number; cachedTokens?: number; cacheWriteTokens?: number };
};

export type RuntimeObservation = (ResourceEvent | {
  kind: "inventory";
  type: "skill";
  scope: ResourceScope;
  count: number;
  fact: "discovered" | "excluded" | "invalid";
} | {
  kind: "context";
  fact: "compaction" | "preview_clipped" | "tool_truncated" | "generation_truncated" | "stop";
  reason?: "length" | "stop" | "toolUse" | "error" | "aborted" | "deferred" | "pending" | "other";
  compaction?: CompactionEvidence;
  inputAfterCompaction?: number;
} | {
  kind: "dropped";
  count: number;
}) & {
  source: "activation" | "configuration" | "benchmark" | "pi" | "codex" | "dsh" | "runtime";
  session?: string;
  callId?: string;
  turn?: number;
};

export type HarnessObservations = {
  schemaVersion: 1;
  key: AttemptKey;
  scoringId?: string;
  verification?: "harbor" | "checks";
  inputs: PublicInputEvidence[];
  events: (RuntimeObservation & { benchmarkStep: string | null })[];
  dropped: { inputs: number; events: number; steps: (string | null)[] };
};

export type HarnessStage = "preparing" | "solving" | "awaiting_verification" | "verifying" | "finalizing";
export type HarnessPreview = { sequence: number } & (
  | { kind: "stage"; stage: HarnessStage; at: number; benchmarkStep: string | null }
  | { kind: "input"; input: PublicInputEvidence }
  | { kind: "event"; event: HarnessObservations["events"][number] }
  | { kind: "coverage"; inputs: number; events: number }
);
