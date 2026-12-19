import type { AttemptKey, ModelRequest } from "arsi-evaluator";
import type { ObservationBatch } from "./observations.js";

/** Keep only the newest revision for each request, independently of the durable mirror. */
export class LiveRequests {
  private readonly pending = new Map<string, { key: AttemptKey; request?: ModelRequest; activeSince?: number }>();
  private timer?: NodeJS.Timeout;
  private sending: Promise<void> | null = null;
  private overflow = false;

  constructor(
    private readonly submit: (batches: ObservationBatch[]) => Promise<void>,
    private readonly warn: (message: string) => void,
  ) {}

  put(key: AttemptKey, request?: ModelRequest): void {
    const id = JSON.stringify([key.runId, key.unitId, key.attemptId, request?.id]);
    if (this.pending.size >= 2048 && !this.pending.has(id)) {
      if (!this.overflow) this.warn("Tracer live queue is full. Some previews were skipped. Saved files remain authoritative.");
      this.overflow = true;
      return;
    }
    this.pending.set(id, request ? { key, request } : { key, activeSince: Date.now() });
    this.schedule();
  }

  private schedule(): void {
    if (this.timer || this.sending || !this.pending.size) return;
    this.timer = setTimeout(() => { void this.send(); }, 100);
    this.timer.unref();
  }

  private send(): Promise<void> {
    if (this.sending) return this.sending;
    clearTimeout(this.timer);
    delete this.timer;
    const grouped = new Map<string, ObservationBatch>();
    let n = 0;
    for (const [id, { key, request, activeSince }] of this.pending) {
      const group = JSON.stringify([key.runId, key.unitId, key.attemptId]);
      const batch: ObservationBatch = grouped.get(group) ?? { schemaVersion: 1, key, sealed: false, requests: [], dropped: 0, reduced: 0 };
      if (request) batch.requests.push(request);
      if (activeSince !== undefined) batch.activeSince = activeSince;
      grouped.set(group, batch);
      this.pending.delete(id);
      if (++n === 256) break;
    }
    this.sending = this.submit([...grouped.values()]).catch(() => {
      this.warn("Tracer live updates unavailable. Reimport the saved run if necessary.");
    }).finally(() => {
      this.sending = null;
      this.schedule();
    });
    return this.sending;
  }

  async flush(): Promise<void> {
    while (this.sending || this.pending.size) await this.send();
  }
}
