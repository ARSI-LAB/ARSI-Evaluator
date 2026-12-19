import { open } from "node:fs/promises";

/** Forwards the latest atomically published ATIF checkpoint when its file changes. */
export class TrajectoryTailer {
  private polling = false;
  private previous = "";
  private timer: NodeJS.Timeout | null = null;
  private inflight: Promise<void> = Promise.resolve();

  constructor(
    private readonly path: string,
    private readonly send: (lines: string[]) => Promise<void>,
    private readonly warn: (message: string, level?: "info" | "warning") => void,
    private readonly intervalMs = 500,
  ) {}

  start(): void {
    this.timer = setInterval(() => {
      if (this.polling) return;
      this.polling = true;
      this.inflight = this.poll().finally(() => { this.polling = false; });
    }, this.intervalMs);
    this.timer.unref?.();
  }

  /** Drain any active poll. Only the committed store may supply the final revision. */
  async stop(): Promise<void> {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.inflight;
  }

  private async poll(): Promise<void> {
    try {
      const handle = await open(this.path, "r");
      try {
        const { ino, mtimeNs, size } = await handle.stat({ bigint: true });
        const signature = [ino, mtimeNs, size].join("/");
        if (this.previous === signature) return;
        // Large checkpoints go through the final inventory once. Do not repeatedly
        // parse or upload them from the evaluator process while the agent runs.
        if (size > 8n * 1024n * 1024n) { this.previous = signature; return; }
        const document: unknown = JSON.parse(await handle.readFile("utf8"));
        await this.send([JSON.stringify(document)]);
        this.previous = signature;
      } finally { await handle.close(); }
    } catch (error) {
      if (!isMissing(error)) this.warn(`cannot forward trajectory: ${describe(error)}`, "warning");
    }
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
