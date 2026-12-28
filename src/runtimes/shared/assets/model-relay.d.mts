import type { UsageSnapshot } from "../model-usage.js";

export function startModelRelay(options: {
  api: string;
  baseUrl: string;
  apiKey: string;
  token: string;
  captureUsage: boolean;
  reportObservations?: boolean;
  observeModelRequest?: import("../../../core/contracts/observations.js").ModelObserver;
  onMessageUsage?: (id: string, usage: import("../../../core/contracts/task.js").JsonValue) => void;
  outputDir?: string;
}): Promise<{ endpoint: string; snapshot(): UsageSnapshot; settle(timeoutMs?: number): Promise<void>; finish(timeoutMs?: number): Promise<UsageSnapshot>; close(): void }>;
