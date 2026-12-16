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
