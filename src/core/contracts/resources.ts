export type ResourceDeclaration = {
  key: string;
  scope: "run" | "worker";
  sharing: "shared" | "exclusive";
  /** Recreated resources cannot carry scoring state between executions. */
  state: "recreatable" | "stateful";
};

export interface ResourceHandle<T> {
  key: string;
  /** An omitted scope is always private to the attempt. */
  scope?: ResourceDeclaration["scope"] | "attempt";
  create(signal: AbortSignal): Promise<T>;
  dispose(resource: T, signal: AbortSignal): Promise<void>;
}

export type ResourceScope = "stage" | "attempt" | "worker" | "run";
export type ResourceOwnership = "owned" | "borrowed" | "operation";
export type ResourceIdentity = {
  schemaVersion: 1;
  resourceId: string;
  scope: ResourceScope;
  ownership: ResourceOwnership;
  provider: string;
  owner: import("./result.js").AttemptKey;
  targetDigest: string;
  stage?: import("./protocol.js").StageIdentity;
};

export type CleanupPhase = "stop" | "confirm" | "collect" | "release";
export type CleanupReason = "completed" | "failed" | "timed-out" | "cancelled";
export type CleanupContext = {
  signal: AbortSignal;
  reason: CleanupReason;
  resource?: ResourceIdentity;
  remainingMs(): number;
};
export interface CleanupAction {
  id: string;
  phase: CleanupPhase;
  after?: readonly string[];
  requires?: readonly string[];
  run(context: CleanupContext): Promise<void>;
}
export type CleanupEvent = {
  id: string;
  phase: CleanupPhase;
  status: "completed" | "failed" | "timed-out" | "skipped" | "unconfirmed";
  durationMs: number;
  blockedBy?: string;
};
type Actions<T> = Partial<Record<CleanupPhase, (value: T, context: CleanupContext) => Promise<void>>>;
/** Locators are reconstructed by the owning provider. Never persist a command, token or remote path. */
export type RecoveryReceipt = {
  provider: string;
  targetDigest: string;
  operationId: string;
};
export type RecoveryRecord = ResourceIdentity & RecoveryReceipt;
export interface RecoveryProvider {
  recoverResource?(record: RecoveryRecord, signal: AbortSignal): Promise<"confirmed" | "unknown" | "unhandled">;
}
type ResourceSpec = { key: string; scope?: ResourceScope; recovery?: RecoveryReceipt };
export type ResourceDefinition<T> = ResourceSpec & (
  | { ownership: "owned"; create(signal: AbortSignal): Promise<T>; cleanup: Actions<T> }
  | { ownership: "borrowed"; acquire(signal: AbortSignal): Promise<T>; returnLease?(value: T, context: CleanupContext): Promise<void> }
  | { ownership: "operation"; target: ResourceLease<unknown>; control(signal: AbortSignal): Promise<boolean>;
      start(signal: AbortSignal): Promise<T>; cleanup: Actions<T> }
);
export interface ResourceLease<T> {
  readonly value: T;
  readonly active: boolean;
  release(): Promise<void>;
}
export interface ResourceScopeManager {
  acquire<T>(spec: ResourceDefinition<T>): Promise<ResourceLease<T>>;
  plan(actions: readonly CleanupAction[]): void;
}
